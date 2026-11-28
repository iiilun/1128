(() => {
  const DATA = window.ELECTION_DATA;
  const MAP = window.TAIWAN_MAP;
  const STORAGE_CUSTOM_POLLS = "poll1128_custom_polls_v1";
  const STORAGE_WEIGHTS = "poll1128_weights_v1";

  const state = {
    view: "weighted",         // 'weighted' | 'prediction' | 'table'
    selectedCode: "63000",    // 預設臺北市
    supportMode: "raw",       // 'raw' | 'normalized' (排除未表態)
    weights: loadWeights(),
    customPolls: loadCustomPolls(),
  };

  function loadWeights() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_WEIGHTS) || "null");
      return saved ? { ...DATA.defaultWeights, ...saved } : { ...DATA.defaultWeights };
    } catch {
      return { ...DATA.defaultWeights };
    }
  }

  function saveWeights() {
    try {
      localStorage.setItem(STORAGE_WEIGHTS, JSON.stringify(state.weights));
    } catch {}
  }

  function loadCustomPolls() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_CUSTOM_POLLS) || "{}");
    } catch {
      return {};
    }
  }

  function saveCustomPolls() {
    try {
      localStorage.setItem(STORAGE_CUSTOM_POLLS, JSON.stringify(state.customPolls));
    } catch {}
  }

  function getCountyPolls(county) {
    const extras = state.customPolls[county.code] || [];
    return [...county.polls, ...extras];
  }

  // ===== 核心加權計算引擎 =====
  function computePollWeight(poll, weights) {
    const elecMs = Date.parse(DATA.electionDate);
    const pubMs = Date.parse(poll.published);
    const daysBefore = Math.max(0, (elecMs - pubMs) / 86400000);

    // 1. 時間衰減：2^(-days / halfLife)
    const wTime = Math.pow(0.5, daysBefore / Math.max(1, weights.halfLifeDays));

    // 2. 樣本數精度校正：sqrt(N / 1068)，限制在 [0.7, 1.4]
    const n = Number(poll.sample) || 1068;
    const wSample = Math.min(1.4, Math.max(0.7, Math.sqrt(n / 1068)));

    // 3. 調查方法權重
    const methodMap = {
      dualFrame: weights.dualFrame,
      landline: weights.landline,
      online: weights.online,
      composite: weights.composite,
    };
    const wMethod = methodMap[poll.methodType] ?? 1.0;

    // 4. 陣營／黨團委託校正（藍綠一視同仁）
    const wPartisan = poll.partisan ? weights.partisanFactor : 1.0;

    return {
      total: wTime * wSample * wMethod * wPartisan,
      wTime,
      wSample,
      wMethod,
      wPartisan,
      daysBefore: Math.round(daysBefore),
    };
  }

  function analyzeCounty(county) {
    const polls = getCountyPolls(county);
    const w = state.weights;
    const partyByName = {};
    county.candidates.forEach((c) => {
      partyByName[c.name] = c.party;
    });

    if (!polls.length) {
      const turnout = predictTurnout(county, null, w);
      return {
        county,
        hasPolls: false,
        polls: [],
        results: [],
        leader: null,
        runnerUp: null,
        margin: null,
        undecided: null,
        turnout,
      };
    }

    const weightedPolls = polls.map((p) => ({
      ...p,
      weightDetail: computePollWeight(p, w),
    }));

    const weightSumAll = weightedPolls.reduce((acc, p) => acc + p.weightDetail.total, 0);

    // 計算每位候選人的加權支持度（僅針對有量測到該候選人的民調做加權平均）
    const allCandidateNames = [...new Set([
      ...county.candidates.map((c) => c.name),
      ...weightedPolls.flatMap((p) => Object.keys(p.values)),
    ])];

    const rawScores = allCandidateNames
      .map((name) => {
        let num = 0;
        let den = 0;
        weightedPolls.forEach((p) => {
          if (typeof p.values[name] === "number") {
            num += p.values[name] * p.weightDetail.total;
            den += p.weightDetail.total;
          }
        });
        if (den === 0) return null;
        return {
          name,
          party: partyByName[name] || "ind",
          raw: num / den,
        };
      })
      .filter(Boolean);

    // 計算加權未表態率
    let uNum = 0;
    let uDen = 0;
    weightedPolls.forEach((p) => {
      if (typeof p.undecided === "number") {
        uNum += p.undecided * p.weightDetail.total;
        uDen += p.weightDetail.total;
      }
    });
    const undecided = uDen > 0 ? uNum / uDen : Math.max(0, 100 - rawScores.reduce((s, r) => s + r.raw, 0));

    // 排除未表態後的重分配比例
    const decidedSum = rawScores.reduce((s, r) => s + r.raw, 0) || 1;
    const results = rawScores
      .map((r) => ({
        ...r,
        normalized: (r.raw / decidedSum) * 100,
      }))
      .sort((a, b) => b.raw - a.raw);

    const leader = results[0] || null;
    const runnerUp = results[1] || null;
    const margin = leader && runnerUp ? leader.raw - runnerUp.raw : null;
    const normalizedMargin = leader && runnerUp ? leader.normalized - runnerUp.normalized : null;

    // 整理每筆民調的權重佔比並按最新排序
    const pollItems = weightedPolls
      .map((p) => ({
        ...p,
        share: (p.weightDetail.total / weightSumAll) * 100,
      }))
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published));

    const turnout = predictTurnout(county, margin, w);

    return {
      county,
      hasPolls: true,
      polls: pollItems,
      results,
      leader,
      runnerUp,
      margin,
      normalizedMargin,
      undecided,
      turnout,
    };
  }

  // ===== 2026 投票率預測模型 =====
  function predictTurnout(county, margin, weights) {
    // 嘉義市 2022 延選 (43.99%) 為異常值，採 2018 常態值為歷史基準
    const isChiayiAnomaly = county.code === "10020";
    const baseline = isChiayiAnomaly
      ? county.turnout2018
      : county.turnout2018 * 0.45 + county.turnout2022 * 0.55;

    let compBoost = 0.6;
    let compLabel = "常態選情";
    if (margin !== null) {
      if (margin < 3) {
        compBoost = 3.2;
        compLabel = "極度激戰（差距 < 3%）";
      } else if (margin < 7) {
        compBoost = 2.0;
        compLabel = "拉鋸選區（差距 3%–7%）";
      } else if (margin < 14) {
        compBoost = 0.8;
        compLabel = "中度競爭";
      } else {
        compBoost = -0.8;
        compLabel = "差距較大";
      }
    }

    const scaledComp = compBoost * weights.turnoutCompetitiveness;
    const predicted = Math.min(82, Math.max(35, baseline + scaledComp + weights.turnoutOffset));

    return {
      baseline: Number(baseline.toFixed(1)),
      compDelta: Number(scaledComp.toFixed(1)),
      offsetDelta: Number(weights.turnoutOffset.toFixed(1)),
      predicted: Number(predicted.toFixed(1)),
      compLabel,
    };
  }

  function partyColor(partyCode) {
    return (DATA.parties[partyCode] && DATA.parties[partyCode].color) || "#dcd8cf";
  }

  function partyName(partyCode) {
    return (DATA.parties[partyCode] && DATA.parties[partyCode].name) || "無黨籍";
  }

  function getAnalysisMap() {
    const map = {};
    DATA.counties.forEach((c) => {
      map[c.code] = analyzeCounty(c);
    });
    return map;
  }

  // ===== SVG 地圖建構 =====
  const svgEl = document.getElementById("taiwanSvg");
  const tooltipEl = document.getElementById("mapTooltip");
  const countyByCode = Object.fromEntries(DATA.counties.map((c) => [c.code, c]));
  let hoverOutlineEl = null;
  let selectedOutlineEl = null;

  function buildSvgOnce() {
    const NS = "http://www.w3.org/2000/svg";
    svgEl.setAttribute("viewBox", MAP.viewBox);
    svgEl.innerHTML = "";

    const insetGroup = document.createElementNS(NS, "g");
    const pathGroup = document.createElementNS(NS, "g");
    const highlightGroup = document.createElementNS(NS, "g");
    const labelGroup = document.createElementNS(NS, "g");

    MAP.order.forEach((code) => {
      const geo = MAP.regions[code];
      const county = countyByCode[code];
      if (!geo || !county) return;

      if (geo.offshore && geo.box) {
        const rect = document.createElementNS(NS, "rect");
        rect.setAttribute("x", geo.box[0]);
        rect.setAttribute("y", geo.box[1]);
        rect.setAttribute("width", geo.box[2]);
        rect.setAttribute("height", geo.box[3]);
        rect.setAttribute("class", "inset-box");
        insetGroup.appendChild(rect);
      }

      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", geo.path);
      path.setAttribute("class", "county-path");
      path.setAttribute("data-code", code);
      path.setAttribute("tabindex", "0");
      path.setAttribute("role", "button");
      path.setAttribute("aria-label", county.name);

      path.addEventListener("click", () => {
        state.selectedCode = code;
        renderAll();
      });

      path.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          state.selectedCode = code;
          renderAll();
        }
      });

      path.addEventListener("mouseenter", (e) => {
        if (hoverOutlineEl && code !== state.selectedCode) {
          hoverOutlineEl.setAttribute("d", geo.path);
          hoverOutlineEl.classList.add("is-visible");
        }
        showTooltip(code, e);
      });
      path.addEventListener("mousemove", (e) => positionTooltip(e));
      path.addEventListener("mouseleave", () => {
        if (hoverOutlineEl) hoverOutlineEl.classList.remove("is-visible");
        hideTooltip();
      });
      path.addEventListener("focus", () => {
        if (hoverOutlineEl && code !== state.selectedCode) {
          hoverOutlineEl.setAttribute("d", geo.path);
          hoverOutlineEl.classList.add("is-visible");
        }
      });
      path.addEventListener("blur", () => {
        if (hoverOutlineEl) hoverOutlineEl.classList.remove("is-visible");
      });

      pathGroup.appendChild(path);

      // 小面積城市使用極細指引線外移標示，避免文字溢出多邊形
      const leaderOffsets = {
        "10017": { dx: 24, dy: -22, anchor: "start" }, // 基隆
        "10018": { dx: -30, dy: -12, anchor: "end" },  // 竹市
        "10020": { dx: -68, dy: 0, anchor: "end" },    // 嘉市
      };
      const offset = leaderOffsets[code];
      const text = document.createElementNS(NS, "text");
      if (offset) {
        const line = document.createElementNS(NS, "line");
        line.setAttribute("x1", geo.label[0]);
        line.setAttribute("y1", geo.label[1]);
        line.setAttribute("x2", geo.label[0] + offset.dx);
        line.setAttribute("y2", geo.label[1] + offset.dy);
        line.setAttribute("class", "leader-line");
        labelGroup.appendChild(line);

        text.setAttribute("x", geo.label[0] + offset.dx + (offset.anchor === "start" ? 5 : -5));
        text.setAttribute("y", geo.label[1] + offset.dy);
        text.style.textAnchor = offset.anchor;
        text.setAttribute("data-outside", "1");
      } else {
        text.setAttribute("x", geo.label[0]);
        text.setAttribute("y", geo.label[1]);
      }
      text.setAttribute("class", "county-label");
      text.setAttribute("data-label-code", code);
      text.textContent = county.short;
      labelGroup.appendChild(text);
    });

    // 頂層外框路徑：永遠繪製在所有縣市多邊形之上，完整包圍不中斷
    hoverOutlineEl = document.createElementNS(NS, "path");
    hoverOutlineEl.setAttribute("class", "outline-hover");
    selectedOutlineEl = document.createElementNS(NS, "path");
    selectedOutlineEl.setAttribute("class", "outline-selected");
    highlightGroup.appendChild(hoverOutlineEl);
    highlightGroup.appendChild(selectedOutlineEl);

    svgEl.appendChild(insetGroup);
    svgEl.appendChild(pathGroup);
    svgEl.appendChild(highlightGroup);
    svgEl.appendChild(labelGroup);
  }

  function showTooltip(code, event) {
    const analysis = getAnalysisMap()[code];
    if (!analysis) return;
    const { county, hasPolls, leader, turnout } = analysis;

    let line2 = "";
    if (state.view === "prediction") {
      if (county.userPrediction) {
        line2 = `我的預測 · ${county.userPrediction.name}`;
      } else {
        line2 = "離島 · 未列入個人預測";
      }
    } else if (hasPolls && leader) {
      const val = state.supportMode === "normalized" ? leader.normalized : leader.raw;
      line2 = `加權領先 ${leader.name} ${val.toFixed(1)}% · 預估投票率 ${turnout.predicted}%`;
    } else {
      line2 = `無公開民調 · 預估投票率 ${turnout.predicted}%`;
    }

    tooltipEl.innerHTML = `${county.name}<span class="tt-sub">${line2}</span>`;
    tooltipEl.classList.add("is-visible");
    positionTooltip(event);
  }

  function positionTooltip(event) {
    const wrap = svgEl.parentElement.getBoundingClientRect();
    const x = event.clientX - wrap.left;
    const y = event.clientY - wrap.top;
    tooltipEl.style.left = `${x}px`;
    tooltipEl.style.top = `${y}px`;
  }

  function hideTooltip() {
    tooltipEl.classList.remove("is-visible");
  }

  // ===== 渲染地圖色彩與計數 =====
  function renderMap(analysisMap) {
    const counts = { dpp: 0, kmt: 0, third: 0, none: 0 };

    DATA.counties.forEach((county) => {
      const a = analysisMap[county.code];
      const path = svgEl.querySelector(`path[data-code="${county.code}"]`);
      const label = svgEl.querySelector(`text[data-label-code="${county.code}"]`);
      if (!path) return;

      let fill = "var(--empty-fill)";
      let opacity = 1;
      let isLightBg = false;

      if (state.view === "prediction") {
        if (county.userPrediction) {
          const p = county.userPrediction.party;
          fill = partyColor(p);
          opacity = 0.88;
          isLightBg = p === "ind" || p === "tpp";
          if (p === "dpp") counts.dpp++;
          else if (p === "kmt") counts.kmt++;
          else counts.third++;
        } else {
          fill = "#222220";
          opacity = 0.7;
        }
      } else {
        if (a.hasPolls && a.leader) {
          const p = a.leader.party;
          fill = partyColor(p);
          // 差距越小透明度略柔，視覺化激戰程度
          const m = a.margin ?? 5;
          opacity = Math.min(0.95, Math.max(0.48, 0.48 + (m / 20) * 0.47));
          isLightBg = (p === "ind" || p === "tpp") && opacity > 0.65;
          if (!county.offshore) {
            if (p === "dpp") counts.dpp++;
            else if (p === "kmt") counts.kmt++;
            else counts.third++;
          }
        } else {
          fill = "var(--empty-fill)";
          opacity = 0.9;
          if (!county.offshore) counts.none++;
        }
      }

      path.style.fill = fill;
      path.style.fillOpacity = opacity;
      if (label && !label.dataset.outside) {
        label.classList.toggle("is-light-bg", isLightBg);
      }
    });

    // 更新頂層選取外框路徑（完整包圍選取縣市之所有邊界，不被相鄰縣市覆蓋）
    if (selectedOutlineEl && MAP.regions[state.selectedCode]) {
      selectedOutlineEl.setAttribute("d", MAP.regions[state.selectedCode].path);
    }
    if (hoverOutlineEl) {
      hoverOutlineEl.classList.remove("is-visible");
    }

    // 頂部統計數字
    const tallyEl = document.getElementById("mapTally");
    const captionEl = document.getElementById("mapCaption");

    if (state.view === "prediction") {
      tallyEl.innerHTML = `
        <span class="tally-item"><i class="swatch" style="background: var(--green)"></i><span class="tally-num">${counts.dpp}</span></span>
        <span class="tally-item"><i class="swatch" style="background: var(--blue)"></i><span class="tally-num">${counts.kmt}</span></span>
        <span class="tally-item"><i class="swatch" style="background: var(--white-party)"></i><span class="tally-num">${counts.third}</span></span>
        <span class="tally-muted">本島 19 縣市私人預測</span>
      `;
      captionEl.textContent = "依你提供的 19 縣市預測著色（離島三縣以虛線附框呈現）；點選任一縣市可對照加權民調。";
    } else {
      tallyEl.innerHTML = `
        <span class="tally-item"><i class="swatch" style="background: var(--green)"></i><span class="tally-num">${counts.dpp}</span></span>
        <span class="tally-item"><i class="swatch" style="background: var(--blue)"></i><span class="tally-num">${counts.kmt}</span></span>
        <span class="tally-item"><i class="swatch" style="background: var(--white-party)"></i><span class="tally-num">${counts.third}</span></span>
        <span class="tally-muted">無公開民調 ${counts.none}（本島計）</span>
      `;
      captionEl.textContent = "顏色深淺反映加權領先幅度；半衰期 " + state.weights.halfLifeDays + " 天，點選縣市檢視加權細節。";
    }
  }

  // ===== 渲染右側縣市分析面板 =====
  function renderDetail(analysisMap) {
    const a = analysisMap[state.selectedCode];
    if (!a) return;
    const { county, hasPolls, results, leader, margin, normalizedMargin, undecided, turnout, polls } = a;

    // 私人預測與加權領先比對
    let predHtml = "";
    if (county.userPrediction) {
      const pColor = partyColor(county.userPrediction.party);
      let matchNote = "";
      if (hasPolls && leader) {
        const same = leader.name === county.userPrediction.name;
        matchNote = same
          ? `<span class="match-tag">與加權領先一致</span>`
          : `<span class="match-tag is-diff">與加權領先不同（目前 ${leader.name}）</span>`;
      } else {
        matchNote = `<span class="match-tag">暫無公開民調可對照</span>`;
      }
      predHtml = `
        <div class="prediction-pill">
          <span class="prediction-label">我的預測</span>
          <span class="prediction-val">
            <i class="swatch" style="background: ${pColor}"></i>
            ${county.userPrediction.name}
          </span>
          ${matchNote}
        </div>
      `;
    } else {
      predHtml = `
        <div class="prediction-pill">
          <span class="prediction-label">離島選區</span>
          <span class="match-tag">未列入本島 19 縣市預測</span>
        </div>
      `;
    }

    // 加權支持度區塊
    let supportSection = "";
    if (hasPolls) {
      const isNorm = state.supportMode === "normalized";
      const rows = results
        .map((r, idx) => {
          const val = isNorm ? r.normalized : r.raw;
          const color = partyColor(r.party);
          return `
            <div class="support-row">
              <div class="support-meta">
                <span class="cand-id">
                  <i class="swatch" style="background: ${color}"></i>
                  ${r.name}
                  <span class="cand-party">${partyName(r.party)}</span>
                </span>
                <span class="cand-pct">${val.toFixed(1)}%</span>
              </div>
              <div class="support-track">
                <div class="support-fill" style="width: ${Math.min(100, val).toFixed(1)}%; background: ${idx === 0 ? color : '#aaa7a188'};"></div>
              </div>
            </div>
          `;
        })
        .join("");

      const activeMargin = isNorm ? normalizedMargin : margin;
      const marginText = activeMargin !== null ? `領先差距 ${activeMargin.toFixed(1)} 個百分點` : "";
      const undText = isNorm ? "已依比例重分配未表態" : `加權未表態 ${undecided.toFixed(1)}%`;

      supportSection = `
        <div class="support-list">${rows}</div>
        <div class="support-subrow">
          <span>${marginText}</span>
          <span>${undText}</span>
        </div>
      `;
    } else {
      const candList = county.candidates
        .map(
          (c) => `
          <span class="cand-plain-item">
            <i class="swatch" style="background: ${partyColor(c.party)}"></i>
            ${c.name} <span class="cand-party">${partyName(c.party)}${c.incumbent ? " · 現任" : ""}</span>
          </span>`
        )
        .join("");
      supportSection = `
        <div class="empty-state">
          <p>${county.noPollNote || "封關前無公開可核對之民調，不補造數值。"}</p>
          <div class="cand-plain-list">${candList}</div>
        </div>
      `;
    }

    // 個別民調明細
    const pollsHtml = polls.length
      ? `<div class="polls-list">
          ${polls
            .map((p) => {
              const scoreText = Object.entries(p.values)
                .map(([name, val]) => `<span>${name} ${Number(val).toFixed(1)}%</span>`)
                .join("");
              const undSpan = typeof p.undecided === "number" ? `<span>未表態 ${Number(p.undecided).toFixed(1)}%</span>` : "";
              const customTag = p.isCustom ? `<span class="poll-badge">私人新增</span>` : "";
              const deleteBtn = p.isCustom
                ? `<button class="poll-delete" data-del-poll="${p.id}">移除</button>`
                : "";
              return `
                <div class="poll-item">
                  <div class="poll-agency">${p.agency} ${customTag}</div>
                  <div class="poll-weight">權重 ${p.share.toFixed(0)}%</div>
                  <div class="poll-scores">${scoreText}${undSpan}</div>
                  <div class="poll-meta">
                    <span>${p.published} · N=${p.sample} · ${p.method}</span>
                    ${deleteBtn}
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>`
      : `<p class="dialog-note">尚無已收錄之單筆民調。你可以點擊右上角「＋ 新增民調」輸入私人追蹤數據。</p>`;

    const compSign = turnout.compDelta >= 0 ? "+" : "";
    const offSign = turnout.offsetDelta >= 0 ? "+" : "";

    const detailEl = document.getElementById("detailPane");
    detailEl.innerHTML = `
      <div class="county-header">
        <div>
          <p class="eyebrow">${county.region} · ${county.code}</p>
          <h1 class="county-title">${county.name}</h1>
        </div>
        ${predHtml}
      </div>

      <div>
        <div class="block-head">
          <p class="eyebrow">加權支持度推估</p>
          ${
            hasPolls
              ? `<div class="seg-toggle">
                  <button class="seg-btn ${state.supportMode === "raw" ? "is-active" : ""}" data-support-mode="raw">原始加權</button>
                  <button class="seg-btn ${state.supportMode === "normalized" ? "is-active" : ""}" data-support-mode="normalized">排除未表態</button>
                </div>`
              : ""
          }
        </div>
        ${supportSection}
      </div>

      <div class="turnout-panel">
        <div>
          <p class="eyebrow">2026 投票率預估</p>
          <div class="turnout-hero">${turnout.predicted.toFixed(1)}<span class="turnout-unit">%</span></div>
        </div>
        <div class="turnout-breakdown">
          <div class="turnout-history">
            <span>2018<strong>${county.turnout2018.toFixed(2)}%</strong></span>
            <span>2022<strong>${county.turnout2022.toFixed(2)}%</strong></span>
          </div>
          <div class="turnout-formula">
            <span>基準 ${turnout.baseline}%</span>
            <span>· ${turnout.compLabel} ${compSign}${turnout.compDelta}%</span>
            <span>· 結構 ${offSign}${turnout.offsetDelta}%</span>
          </div>
          ${county.turnoutNote ? `<div class="turnout-note">${county.turnoutNote}</div>` : ""}
        </div>
      </div>

      <div>
        <div class="block-head">
          <p class="eyebrow">收錄民調與權重（${polls.length} 筆）</p>
          <button class="add-poll-trigger" id="openAddPollBtn">＋ 新增民調</button>
        </div>
        ${pollsHtml}
      </div>
    `;

    // 綁定支援度模式切換
    detailEl.querySelectorAll("[data-support-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.supportMode = btn.dataset.supportMode;
        renderAll();
      });
    });

    // 綁定新增私人民調按鈕
    const addBtn = detailEl.querySelector("#openAddPollBtn");
    if (addBtn) {
      addBtn.addEventListener("click", () => openAddPollModal(county));
    }

    // 綁定移除私人民調按鈕
    detailEl.querySelectorAll("[data-del-poll]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.delPoll;
        const list = state.customPolls[county.code] || [];
        state.customPolls[county.code] = list.filter((p) => p.id !== id);
        saveCustomPolls();
        renderAll();
      });
    });
  }

  // ===== 渲染全臺總覽表 =====
  function renderTable(analysisMap) {
    const tbody = document.querySelector("#overviewTable tbody");
    const summaryEl = document.getElementById("overviewSummary");

    let matchCount = 0;
    let comparedCount = 0;
    const avgTurnout =
      DATA.counties.filter((c) => !c.offshore).reduce((s, c) => s + analysisMap[c.code].turnout.predicted, 0) / 19;

    const rowsHtml = DATA.counties
      .map((county) => {
        const a = analysisMap[county.code];
        const isNorm = state.supportMode === "normalized";

        let leadCell = `<span class="tally-muted">—</span>`;
        let scoreCell = `<span class="tally-muted">無公開民調</span>`;
        let marginCell = `<span class="tally-muted">—</span>`;

        if (a.hasPolls && a.leader) {
          leadCell = `<i class="dot-inline" style="background: ${partyColor(a.leader.party)}"></i>${a.leader.name}`;
          scoreCell = a.results
            .slice(0, 2)
            .map((r) => `${r.name} ${(isNorm ? r.normalized : r.raw).toFixed(1)}%`)
            .join(" / ");
          const m = isNorm ? a.normalizedMargin : a.margin;
          marginCell = m !== null ? `+${m.toFixed(1)}%` : "—";
        }

        let predCell = `<span class="tally-muted">未列入</span>`;
        let diffCell = `<span class="tally-muted">—</span>`;
        if (county.userPrediction) {
          predCell = `<i class="dot-inline" style="background: ${partyColor(county.userPrediction.party)}"></i>${county.userPrediction.name}`;
          if (a.hasPolls && a.leader) {
            comparedCount++;
            if (a.leader.name === county.userPrediction.name) {
              matchCount++;
              diffCell = `<span class="tag-match">一致</span>`;
            } else {
              diffCell = `<span class="tag-diff">分歧</span>`;
            }
          }
        }

        return `
          <tr data-jump-code="${county.code}" class="${county.offshore ? "is-offshore" : ""}">
            <td>${county.name}</td>
            <td>${leadCell}</td>
            <td>${scoreCell}</td>
            <td>${marginCell}</td>
            <td>${a.turnout.predicted.toFixed(1)}%</td>
            <td>${predCell}</td>
            <td>${diffCell}</td>
          </tr>
        `;
      })
      .join("");

    tbody.innerHTML = rowsHtml;
    summaryEl.innerHTML = `
      <span>本島平均預估投票率 ${avgTurnout.toFixed(1)}%</span>
      <span>預測與加權一致 ${matchCount} / ${comparedCount} 縣市</span>
    `;

    tbody.querySelectorAll("tr[data-jump-code]").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.selectedCode = tr.dataset.jumpCode;
        state.view = "weighted";
        renderAll();
      });
    });
  }

  // ===== 檢視模式切換 =====
  function syncViewVisibility() {
    const mapWs = document.getElementById("mapWorkspace");
    const tableWs = document.getElementById("tableWorkspace");

    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.view === state.view);
    });

    const isTable = state.view === "table";
    mapWs.classList.toggle("is-hidden", isTable);
    tableWs.classList.toggle("is-hidden", !isTable);
  }

  function renderAll() {
    syncViewVisibility();
    const analysisMap = getAnalysisMap();
    renderMap(analysisMap);
    renderDetail(analysisMap);
    renderTable(analysisMap);
  }

  // ===== 權重設定 Dialog =====
  const weightsDialog = document.getElementById("weightsDialog");
  const sourceDialog = document.getElementById("sourceDialog");
  const addPollDialog = document.getElementById("addPollDialog");

  function syncWeightControls() {
    const w = state.weights;
    document.getElementById("ctrlHalfLife").value = w.halfLifeDays;
    document.getElementById("valHalfLife").textContent = `${w.halfLifeDays} 天`;

    document.getElementById("ctrlDualFrame").value = w.dualFrame;
    document.getElementById("valDualFrame").textContent = `${w.dualFrame.toFixed(2)}×`;

    document.getElementById("ctrlLandline").value = w.landline;
    document.getElementById("valLandline").textContent = `${w.landline.toFixed(2)}×`;

    document.getElementById("ctrlOnline").value = w.online;
    document.getElementById("valOnline").textContent = `${w.online.toFixed(2)}×`;

    document.getElementById("ctrlPartisan").value = w.partisanFactor;
    document.getElementById("valPartisan").textContent = `${w.partisanFactor.toFixed(2)}×`;

    document.getElementById("ctrlComp").value = w.turnoutCompetitiveness;
    document.getElementById("valComp").textContent = `${w.turnoutCompetitiveness.toFixed(2)}×`;

    document.getElementById("ctrlOffset").value = w.turnoutOffset;
    const sign = w.turnoutOffset >= 0 ? "+" : "";
    document.getElementById("valOffset").textContent = `${sign}${w.turnoutOffset.toFixed(1)}%`;
  }

  function bindControls() {
    // 導覽切換
    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.view = btn.dataset.view;
        renderAll();
      });
    });

    // Dialog 開關
    document.getElementById("openWeightsBtn").addEventListener("click", () => {
      syncWeightControls();
      weightsDialog.showModal();
    });
    document.getElementById("openSourceBtn").addEventListener("click", () => {
      sourceDialog.showModal();
    });

    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        btn.closest("dialog").close();
      });
    });

    [weightsDialog, sourceDialog, addPollDialog].forEach((dlg) => {
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg) dlg.close();
      });
    });

    // 滑桿即時重算
    const bindRange = (id, key, parseFn = parseFloat) => {
      document.getElementById(id).addEventListener("input", (e) => {
        state.weights[key] = parseFn(e.target.value);
        saveWeights();
        syncWeightControls();
        renderAll();
      });
    };

    bindRange("ctrlHalfLife", "halfLifeDays", (v) => parseInt(v, 10));
    bindRange("ctrlDualFrame", "dualFrame");
    bindRange("ctrlLandline", "landline");
    bindRange("ctrlOnline", "online");
    bindRange("ctrlPartisan", "partisanFactor");
    bindRange("ctrlComp", "turnoutCompetitiveness");
    bindRange("ctrlOffset", "turnoutOffset");

    document.getElementById("resetWeightsBtn").addEventListener("click", () => {
      state.weights = { ...DATA.defaultWeights };
      saveWeights();
      syncWeightControls();
      renderAll();
    });

    // 提交新增私人民調
    document.getElementById("addPollForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const code = document.getElementById("pollCountyCode").value;
      const agency = document.getElementById("pollAgency").value.trim();
      const published = document.getElementById("pollDate").value;
      const sample = parseInt(document.getElementById("pollSample").value, 10) || 1068;
      const methodType = document.getElementById("pollMethodType").value;
      const partisan = document.getElementById("pollPartisan").checked;
      const undecided = parseFloat(document.getElementById("pollUndecided").value);

      const methodLabels = {
        dualFrame: "市話＋手機雙底冊",
        landline: "純市話隨機抽樣",
        online: "網路問卷",
      };

      const values = {};
      document.querySelectorAll("[data-cand-input]").forEach((inp) => {
        const val = parseFloat(inp.value);
        if (!Number.isNaN(val)) {
          values[inp.dataset.candInput] = val;
        }
      });

      if (!Object.keys(values).length) return;

      const entry = {
        id: `custom-${Date.now()}`,
        agency,
        published,
        sample,
        method: methodLabels[methodType] + (partisan ? "（陣營委託）" : ""),
        methodType,
        partisan,
        values,
        undecided: Number.isNaN(undecided) ? undefined : undecided,
        isCustom: true,
      };

      if (!state.customPolls[code]) state.customPolls[code] = [];
      state.customPolls[code].push(entry);
      saveCustomPolls();
      addPollDialog.close();
      renderAll();
    });
  }

  function openAddPollModal(county) {
    document.getElementById("pollCountyCode").value = county.code;
    document.getElementById("addPollTitle").textContent = `新增民調 · ${county.name}`;
    document.getElementById("pollAgency").value = "";
    document.getElementById("pollPartisan").checked = false;

    const wrap = document.getElementById("pollCandidateInputs");
    wrap.innerHTML = county.candidates
      .map(
        (c) => `
        <div class="field-row">
          <label>${c.name}（${partyName(c.party)} %）</label>
          <input type="number" step="0.1" min="0" max="100" data-cand-input="${c.name}" placeholder="0.0" required />
        </div>`
      )
      .join("");

    addPollDialog.showModal();
  }

  // ===== 初始化 =====
  buildSvgOnce();
  bindControls();
  syncWeightControls();
  renderAll();
})();
