(function () {
  "use strict";

  var DEFAULTS = { ip: "", port: "8096", step: 60, poll: 3, apiCode: "" };
  var STORAGE_KEY = "onlyt-remote-settings";
  var APP_VERSION = "1.6.2";
  var BUILD_DATE = "2026-12-29";
  // OnlyT's own status endpoint, when its "Throttled" setting is on, rejects
  // a request if it arrives less than 2000ms after the last one it accepted
  // (confirmed from OnlyT's own source). The old 300ms re-check interval was
  // far more aggressive than that, so most re-checks during a confirmation
  // wait were themselves getting throttled rather than seeing real data -
  // meaning a genuinely successful Start/Stop/duration change could still
  // end up reported as "unconfirmed" purely because of this collision, not
  // because anything was actually wrong. 2200ms leaves a safety margin above
  // OnlyT's 2000ms minimum; the attempt count is cut from 20 to 4 to keep
  // roughly the same ~6-9s total wait rather than ballooning it.
  var CONFIRM_INTERVAL_MS = 2200;
  var CONFIRM_ATTEMPTS = 4;

  var state = {
    settings: loadSettings(),
    // "weekday" or "weekend" — picks which section-label set to show. Defaults
    // fresh on every app open to whatever today actually is (Sat/Sun = weekend),
    // matching OnlyT's own Automatic mode, rather than remembering whatever tab
    // was last tapped — so nobody has to touch either app for this to be right.
    meetingMode: autoMeetingModeForToday(),
    items: [],
    status: null,
    pollTimer: null,
    collapsed: {}, // sectionKey -> bool
    pending: {}, // talkId -> true while a start/stop request is in flight
    refreshToken: 0, // guards against an older, slower refresh() overwriting a newer one
    // talkId -> seconds, while a duration adjust is in flight or not yet confirmed
    // by OnlyT. Every refresh() replaces state.items with brand new objects (by
    // reference), so a plain "set a field on this item" update gets silently lost
    // the moment a poll lands in between the tap and OnlyT's response — this
    // override is keyed by talkId instead, so it survives that regardless of
    // which item object is currently in state.items.
    durationOverride: {},
    durationOverrideSetAt: {}, // talkId -> Date.now(), for the same staleness check as state.pending
    liveClock: null, // the one currently-live talk's countdown anchor, re-synced on every refresh
    actionBannerTimer: null, // clears the action-feedback banner after it's had a few seconds to be read
    completedThisSession: {}, // talkId -> true once observed to stop running during this page load;
    // deliberately in-memory only (never persisted), so a close/reopen of the
    // webapp starts with none of OnlyT's own leftover completedTimeSecs shown.
    manual: {
      running: false,
      hasStarted: false, // false means "still showing the input fields' live value",
      // true means "has a real remaining-time state of its own" (paused or counting
      // down) - otherwise a fresh idle timer would show 0:00 instead of the entered duration
      remainingAtStart: 0, // seconds remaining as of the last Start/Resume tap
      startedAt: null // Date.now() at that tap; wall-clock based like liveClock, so a
      // backgrounded/throttled tab still catches up correctly once it's active again
    }
  };

  var els = {
    list: document.getElementById("timerList"),
    empty: document.getElementById("emptyState"),
    manualTimer: document.getElementById("manualTimer"),
    manualMinutesInput: document.getElementById("manualMinutesInput"),
    manualSecondsInput: document.getElementById("manualSecondsInput"),
    manualDisplay: document.getElementById("manualDisplay"),
    manualStartBtn: document.getElementById("manualStartBtn"),
    manualPauseBtn: document.getElementById("manualPauseBtn"),
    manualResetBtn: document.getElementById("manualResetBtn"),
    banner: document.getElementById("connectionBanner"),
    actionBanner: document.getElementById("actionBanner"),
    settingsBtn: document.getElementById("settingsBtn"),
    bellBtn: document.getElementById("bellBtn"),
    overlay: document.getElementById("settingsOverlay"),
    ipInput: document.getElementById("ipInput"),
    portInput: document.getElementById("portInput"),
    stepInput: document.getElementById("stepInput"),
    pollInput: document.getElementById("pollInput"),
    apiCodeInput: document.getElementById("apiCodeInput"),
    testBtn: document.getElementById("testBtn"),
    saveBtn: document.getElementById("saveBtn"),
    closeSettingsBtn: document.getElementById("closeSettingsBtn"),
    testResult: document.getElementById("testResult"),
    diagnosticBtn: document.getElementById("diagnosticBtn"),
    diagnosticResult: document.getElementById("diagnosticResult"),
    clearLastBtn: document.getElementById("clearLastBtn"),
    modeTabs: document.getElementById("modeTabs"),
    versionLabel: document.getElementById("versionLabel"),
    aboutBtn: document.getElementById("aboutBtn"),
    aboutOverlay: document.getElementById("aboutOverlay"),
    closeAboutBtn: document.getElementById("closeAboutBtn"),
    clearConfirmOverlay: document.getElementById("clearConfirmOverlay"),
    clearCancelBtn: document.getElementById("clearCancelBtn"),
    clearConfirmBtn: document.getElementById("clearConfirmBtn")
  };

  function loadSettings() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return Object.assign({}, DEFAULTS);
      var parsed = JSON.parse(raw);
      return Object.assign({}, DEFAULTS, parsed);
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function saveSettings(s) {
    state.settings = s;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  }

  // Saturday/Sunday counts as the weekend meeting, Monday-Friday as midweek.
  function autoMeetingModeForToday() {
    var day = new Date().getDay(); // 0 = Sunday ... 6 = Saturday
    return (day === 0 || day === 6) ? "weekend" : "weekday";
  }

  function baseUrl() {
    var s = state.settings;
    return "http://" + s.ip + ":" + s.port + "/api/v4";
  }

  function hasValidConnection() {
    return !!(state.settings.ip && state.settings.port);
  }

  function apiFetch(path, options) {
    options = options || {};
    var url = baseUrl() + path;
    var opts = Object.assign({ method: "GET" }, options);
    opts.headers = Object.assign({}, opts.headers || {});
    if (opts.body && typeof opts.body !== "string") {
      // OnlyT's own server never reads this header — it just parses whatever
      // bytes arrive as JSON regardless of what Content-Type says — so this
      // is free to pick: text/plain is one of the three CORS-"safe" content
      // types (unlike application/json), and some routers' built-in security
      // scanning inspects or blocks POST bodies specifically flagged as JSON,
      // which application/json invites and text/plain doesn't.
      opts.headers["Content-Type"] = "text/plain;charset=UTF-8";
      opts.body = JSON.stringify(opts.body);
    }
    // OnlyT's own optional "Programming API" security code, set in OnlyT's
    // Settings > Programming API > Code field. When OnlyT has one configured
    // it rejects every request (401) that doesn't carry it as this header —
    // the Start/Stop/duration taps then look like they're being silently
    // ignored or reset, when really they're just being refused.
    if (state.settings.apiCode) {
      opts.headers["ApiCode"] = state.settings.apiCode;
    }
    return fetch(url, opts).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          throw new Error("HTTP " + res.status + (t ? (": " + t) : ""));
        });
      }
      var ct = res.headers.get("content-type") || "";
      if (ct.indexOf("application/json") !== -1) return res.json();
      return res.text();
    });
  }

  // fetch() itself rejects with a TypeError (e.g. "Failed to fetch") for a
  // real network failure — a dropped Wi-Fi packet, OnlyT momentarily
  // unreachable — as opposed to the plain Error with an "HTTP ..." message
  // apiFetch throws above for a response that came back but wasn't ok (401,
  // 400, etc). Only the former is worth retrying silently: retrying an
  // actual rejection from OnlyT would just get the same answer again.
  function isNetworkError(err) {
    return err instanceof TypeError;
  }

  // Used for the write actions a person is actively waiting on (Start/Stop,
  // duration, bell) — a single-blip "Failed to fetch" on a local Wi-Fi
  // network is common enough that it shouldn't need a manual retry tap.
  // Polling (refresh()) doesn't need this: it already retries every poll
  // interval on its own.
  function apiFetchRetrying(path, options, attemptsLeft) {
    if (attemptsLeft === undefined) attemptsLeft = 3;
    return apiFetch(path, options).catch(function (err) {
      if (!isNetworkError(err) || attemptsLeft <= 1) throw err;
      // A busy venue Wi-Fi (many phones on the same network during a meeting,
      // as opposed to quiet testing at home) can need more than one retry to
      // get a request through — each attempt waits a little longer than the
      // last rather than hammering an already-congested network.
      var delayMs = (4 - attemptsLeft) * 500;
      return wait(delayMs).then(function () {
        return apiFetchRetrying(path, options, attemptsLeft - 1);
      });
    });
  }

  function showBanner(msg) {
    if (!msg) {
      els.banner.classList.add("hidden");
      els.banner.textContent = "";
      return;
    }
    els.banner.textContent = msg;
    els.banner.classList.remove("hidden");
  }

  // For Start/Stop/duration feedback specifically — separate from showBanner()
  // above, which refresh() clears on every successful poll (every few
  // seconds). A message here would otherwise flash for under a second before
  // the very next background poll wiped it, making real failures look like
  // nothing happened at all. This one is only ever cleared by its own timer
  // or the next action, so it's actually readable.
  function showActionBanner(msg) {
    clearTimeout(state.actionBannerTimer);
    els.actionBanner.textContent = msg;
    els.actionBanner.classList.remove("hidden");
    state.actionBannerTimer = setTimeout(function () {
      els.actionBanner.classList.add("hidden");
    }, 8000);
  }

  function fmtDuration(totalSecs) {
    totalSecs = Math.max(0, Math.round(totalSecs || 0));
    var m = Math.floor(totalSecs / 60);
    var s = totalSecs % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  // Counts past zero into overtime (e.g. "+0:05") instead of clamping at 0,
  // since that's the whole point of a live "how are we doing right now" readout.
  function fmtSigned(totalSecs) {
    var neg = totalSecs < 0;
    var abs = Math.round(Math.abs(totalSecs));
    var m = Math.floor(abs / 60);
    var s = abs % 60;
    return (neg ? "+" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }

  // How far off the planned time the talk actually ran, once it's been stopped.
  // OnlyT reports the actual elapsed time as completedTimeSecs (per the real device
  // response you shared); comparing it to the currently-shown planned duration
  // gives the under/over figure, e.g. "-0:04" (finished early) or "+0:02" (ran over).
  function completedDeltaSecs(item) {
    if (typeof item.completedTimeSecs !== "number") return null;
    return item.completedTimeSecs - plannedDuration(item);
  }

  function fmtCompletedDelta(deltaSecs) {
    var sign = deltaSecs > 0 ? "+" : (deltaSecs < 0 ? "-" : "");
    var abs = Math.round(Math.abs(deltaSecs));
    var m = Math.floor(abs / 60);
    var s = abs % 60;
    return sign + m + ":" + (s < 10 ? "0" : "") + s;
  }

  // OnlyT's status.timeElapsed looks like "00:01:23" or "00:01:23.456".
  function parseElapsed(str) {
    if (!str || typeof str !== "string") return 0;
    var parts = str.split(":");
    if (parts.length < 3) return 0;
    var h = parseInt(parts[0], 10) || 0;
    var m = parseInt(parts[1], 10) || 0;
    var s = parseFloat(parts[2]) || 0;
    return h * 3600 + m * 60 + s;
  }

  // OnlyT has no per-item "running" field. Instead GET /timers returns a single
  // top-level "status" object (the currently selected talk in OnlyT's own window),
  // with status.talkId and status.isRunning. A timer counts as running only when
  // it's the one named by status.talkId AND status.isRunning is true.
  function isRunning(item) {
    var status = state.status;
    if (!status || typeof status.isRunning !== "boolean") return false;
    return status.isRunning && String(status.talkId) === String(item.talkId);
  }

  function isPaused(item) {
    var status = state.status;
    if (!status || typeof status.isPaused !== "boolean") return false;
    return status.isPaused && String(status.talkId) === String(item.talkId);
  }

  // The raw value OnlyT itself last reported — ignores any not-yet-confirmed
  // local override, so it's safe to use when checking whether OnlyT has
  // actually caught up with a change just sent.
  function rawPlannedDuration(item) {
    if (typeof item.modifiedDurationSecs === "number") return item.modifiedDurationSecs;
    if (typeof item.originalDurationSecs === "number") return item.originalDurationSecs;
    return 0;
  }

  function plannedDuration(item) {
    var override = state.durationOverride[item.talkId];
    if (typeof override === "number") return override;
    return rawPlannedDuration(item);
  }

  function getItemByTalkId(talkId) {
    for (var i = 0; i < state.items.length; i++) {
      if (String(state.items[i].talkId) === String(talkId)) return state.items[i];
    }
    return null;
  }

  function sectionLabel(item) {
    return item.meetingSectionNameLocalised || item.meetingSectionNameInternal || "Other";
  }

  // The congregation's preferred wording for the three standard midweek section
  // headers, overriding whatever shorter name OnlyT itself reports. Only applied
  // in Weekday mode — Weekend mode always shows OnlyT's own section labels,
  // since the custom wording is specific to the midweek meeting's own parts.
  function sectionDisplayLabel(key, fallbackLabel) {
    if (state.meetingMode !== "weekday") return fallbackLabel;
    var k = (key || "").toLowerCase();
    if (k.indexOf("treasur") !== -1) return "Treasures From God's Word";
    if (k.indexOf("minist") !== -1) return "Apply Yourself To The Field Ministry";
    if (k.indexOf("living") !== -1 || k.indexOf("christian") !== -1) return "Living As Christians";
    return fallbackLabel;
  }

  // Groups by the internal name (stable key even if localisation/translation changes
  // the displayed text), falling back to the localised name when internal is absent.
  function sectionKey(item) {
    return item.meetingSectionNameInternal || item.meetingSectionNameLocalised || "other";
  }

  // Colour-codes the three standard midweek sections; only in Weekday mode.
  // Weekend mode gets a neutral default rather than guessing a wrong colour.
  function sectionColorClass(key) {
    if (state.meetingMode !== "weekday") return "section-other";
    var k = (key || "").toLowerCase();
    if (k.indexOf("treasur") !== -1) return "section-treasures";
    if (k.indexOf("minist") !== -1) return "section-ministry";
    if (k.indexOf("living") !== -1 || k.indexOf("christian") !== -1) return "section-living";
    return "section-other";
  }

  // Section keys that only ever belong to the other meeting type. Filtering on
  // this stable internal key (rather than the talk title or exact duration,
  // which change week to week as the actual talks/timings are assigned) means
  // the filter keeps working no matter what that week's weekday programme is.
  // Confirmed against a real OnlyT weekend response: both Public Talk and
  // Watchtower Study are tagged with the single internal key "Weekend"
  // (talk-specific titles, but one shared section key) rather than separate
  // "public"/"watchtower" keys.
  var WEEKEND_ONLY_KEYS = ["weekend"];
  var WEEKDAY_ONLY_KEYS = ["treasur", "minist", "living"];

  // Filters items down to just the ones belonging to the selected meeting type.
  // OnlyT only ever has ONE meeting's items loaded at a time (there's no API to
  // switch it — that's a manual, PC-side setting), so if the tablet's tab is set
  // to, say, Weekend while OnlyT is still serving the midweek meeting, this
  // correctly filters everything out rather than leaking the wrong items through.
  function itemsForCurrentMode(items) {
    var excluded = state.meetingMode === "weekend" ? WEEKDAY_ONLY_KEYS
      : state.meetingMode === "weekday" ? WEEKEND_ONLY_KEYS
      : [];
    if (!excluded.length) return items;
    return items.filter(function (item) {
      var k = sectionKey(item).toLowerCase();
      return !excluded.some(function (bad) { return k.indexOf(bad) !== -1; });
    });
  }

  function groupBySection(items) {
    items = itemsForCurrentMode(items);
    var order = [];
    var map = {};
    items.forEach(function (item) {
      var key = sectionKey(item);
      if (!map[key]) {
        map[key] = { key: key, label: sectionDisplayLabel(key, sectionLabel(item)), items: [] };
        order.push(key);
      }
      map[key].items.push(item);
    });
    return order.map(function (key) { return map[key]; });
  }

  // OnlyT's own status is a single global slot (one talkId at a time), so only
  // one item can genuinely be running/paused at once anyway — but mashing
  // Start on a second item while the first is still catching up (see
  // waitForExpectedRunning) is exactly what produced the "glitchy" behaviour.
  // Blocking Start on every item except whichever one already holds that slot
  // stops that at the source.
  function anotherItemIsActive(item) {
    var status = state.status;
    if (!status || typeof status.talkId === "undefined") return false;
    if (String(status.talkId) === String(item.talkId)) return false;
    return !!(status.isRunning || status.isPaused);
  }

  function buildItemRow(item) {
    var running = isRunning(item);
    var paused = !running && isPaused(item);
    var duration = plannedDuration(item);
    var blockedByOther = !running && !paused && anotherItemIsActive(item);

    var li = document.createElement("li");
    li.className = "timer-card" + (running ? " running" : "") + (paused ? " paused" : "");

    var title = document.createElement("div");
    title.className = "timer-title";
    title.textContent = item.talkTitle || ("Item " + item.talkId);

    var cardBody = document.createElement("div");
    cardBody.className = "card-body";

    var leftCol = document.createElement("div");
    leftCol.className = "left-col";

    var adjustGroup = document.createElement("div");
    adjustGroup.className = "adjust-group";

    var durEl = document.createElement("div");
    // Grey rather than green while running: a visual cue that it's locked
    // and can't be adjusted until the talk is stopped.
    durEl.className = "timer-duration" + (running ? " locked" : "");
    durEl.textContent = fmtDuration(duration);

    var minusBtn = document.createElement("button");
    minusBtn.className = "adjust-btn";
    minusBtn.textContent = "−";
    minusBtn.disabled = running;
    minusBtn.setAttribute("aria-label", "Decrease duration");
    minusBtn.addEventListener("click", function () {
      adjustDuration(item, -state.settings.step);
    });

    var plusBtn = document.createElement("button");
    plusBtn.className = "adjust-btn";
    plusBtn.textContent = "+";
    plusBtn.disabled = running;
    plusBtn.setAttribute("aria-label", "Increase duration");
    plusBtn.addEventListener("click", function () {
      adjustDuration(item, state.settings.step);
    });

    adjustGroup.appendChild(minusBtn);
    adjustGroup.appendChild(durEl);
    adjustGroup.appendChild(plusBtn);

    leftCol.appendChild(adjustGroup);

    // Start/Stop sits beside the left column (duration + LIVE/LAST stacked
    // vertically), vertically centred against however tall that column is —
    // so LIVE lines up directly under the duration digits above it.
    var controls = document.createElement("div");
    controls.className = "control-group";
    var isPending = !!state.pending[item.talkId];

    if (isPending) {
      // The button disappears the instant it's tapped, rather than guessing
      // what OnlyT will say. It reappears, showing the real state, once the
      // actual response (via the next refresh) confirms it.
      var pendingEl = document.createElement("div");
      pendingEl.className = "btn pending";
      pendingEl.textContent = "…";
      controls.appendChild(pendingEl);
    } else if (blockedByOther) {
      // Only one talk can genuinely be live in OnlyT at a time; disabling
      // Start everywhere else prevents the double-press race that caused the
      // glitchy behaviour, rather than just hoping nobody taps two at once.
      var blockedBtn = document.createElement("button");
      blockedBtn.className = "btn start disabled";
      blockedBtn.textContent = "Start";
      blockedBtn.disabled = true;
      blockedBtn.title = "Stop the currently running timer first";
      controls.appendChild(blockedBtn);
    } else {
      var startStopBtn = document.createElement("button");
      startStopBtn.className = "btn " + (running ? "stop" : "start");
      startStopBtn.textContent = running ? "Stop" : (paused ? "Resume" : "Start");
      startStopBtn.addEventListener("click", function () {
        toggleRunning(item, running);
      });
      controls.appendChild(startStopBtn);

      if (paused) {
        var resetBtn = document.createElement("button");
        resetBtn.className = "btn secondary";
        resetBtn.textContent = "Reset";
        resetBtn.title = "Stop and reset to the full planned duration";
        resetBtn.addEventListener("click", function () {
          toggleRunning(item, true);
        });
        controls.appendChild(resetBtn);
      }
    }

    // LIVE/LAST sit directly under the duration digits, in the same left
    // column, rather than under the whole row — keeping them column-aligned
    // with the timer above instead of the Start/Stop button beside them.
    var statusRow = document.createElement("div");
    statusRow.className = "status-row";

    // A live, ticking "how much time is actually left" readout, separate from
    // the adjustable preset duration above. Only built for the one item that's
    // actually running/paused right now — tickLiveCountdown() fills it in and
    // keeps it moving every half-second, independent of the poll cycle.
    if (running || paused) {
      var liveWrap = document.createElement("div");
      liveWrap.className = "live-wrap";
      liveWrap.setAttribute("data-talk-id", String(item.talkId));
      var liveCaption = document.createElement("div");
      liveCaption.className = "live-caption";
      liveCaption.textContent = "LIVE";
      var liveEl = document.createElement("div");
      liveEl.className = "live-countdown";
      liveWrap.appendChild(liveCaption);
      liveWrap.appendChild(liveEl);
      statusRow.appendChild(liveWrap);
    }

    // Once stopped, a persistent note of how that run actually went versus the
    // plan — so if the chairman later asks how a student did for time, it's
    // still visible without anyone having had to write it down.
    var completedDelta = completedDeltaSecs(item);
    if (!running && !paused && completedDelta !== null && state.completedThisSession[item.talkId]) {
      var lastWrap = document.createElement("div");
      lastWrap.className = "live-wrap";
      var lastCaption = document.createElement("div");
      lastCaption.className = "live-caption";
      lastCaption.textContent = "LAST";
      var lastEl = document.createElement("div");
      lastEl.className = "live-countdown" + (completedDelta > 0 ? " overtime" : "");
      lastEl.textContent = fmtCompletedDelta(completedDelta);
      lastWrap.appendChild(lastCaption);
      lastWrap.appendChild(lastEl);
      statusRow.appendChild(lastWrap);
    }

    if (statusRow.children.length) leftCol.appendChild(statusRow);

    cardBody.appendChild(leftCol);
    cardBody.appendChild(controls);

    li.appendChild(title);
    li.appendChild(cardBody);
    return li;
  }

  // A phone/tablet's browser can suspend or heavily throttle JS timers while
  // its screen is off or the app is backgrounded — observed in the field as a
  // Stop/Start tap left stuck showing "…" indefinitely, because the retry/
  // confirm chain that would normally clear it within ~7s got paused along
  // with everything else. Rather than trust that chain alone, every render()
  // also checks the real wall-clock age of each pending flag directly, so a
  // stuck one gets cleared (and the real state shown) as soon as anything
  // runs again — a poll tick, a tap, or the page becoming visible again —
  // regardless of whether the original action's own timers ever resume.
  function clearStalePending() {
    var now = Date.now();
    var hadStale = false;
    Object.keys(state.pending).forEach(function (talkId) {
      if (now - state.pending[talkId] > 15000) {
        delete state.pending[talkId];
        hadStale = true;
      }
    });
    Object.keys(state.durationOverrideSetAt).forEach(function (talkId) {
      if (now - state.durationOverrideSetAt[talkId] > 15000) {
        delete state.durationOverride[talkId];
        delete state.durationOverrideSetAt[talkId];
        hadStale = true;
      }
    });
    if (hadStale) {
      showActionBanner("A previous action took too long to confirm — showing OnlyT's current state. Try again if needed.");
    }
  }

  function render() {
    clearStalePending();
    if (state.meetingMode === "manual") {
      els.list.classList.add("hidden");
      els.empty.classList.add("hidden");
      els.banner.classList.add("hidden");
      els.manualTimer.classList.remove("hidden");
      tickManualTimer();
      return;
    }
    els.manualTimer.classList.add("hidden");
    els.list.classList.remove("hidden");
    els.list.innerHTML = "";
    if (!state.items.length) {
      els.empty.textContent = "No agenda items found. Check your connection settings.";
      els.empty.classList.remove("hidden");
      return;
    }
    // OnlyT only ever has one meeting's items loaded at a time, so if the selected
    // tab doesn't match what's actually loaded on the PC, every item gets filtered
    // out here — show a message explaining that, rather than just a blank screen.
    if (!itemsForCurrentMode(state.items).length) {
      els.empty.textContent = "The timer app hasn't loaded any data for this meeting. Try the other tab.";
      els.empty.classList.remove("hidden");
      return;
    }
    els.empty.classList.add("hidden");
    renderBody();
    // render() rebuilds the whole list from scratch (including the live-countdown
    // placeholders, which start hidden), so immediately fill them in rather than
    // waiting for tickLiveCountdown()'s own schedule — otherwise every poll-driven
    // render causes a brief hide/show flicker tied to the poll interval.
    tickLiveCountdown();
  }

  function renderBody() {

    var sections = groupBySection(state.items);

    sections.forEach(function (section) {
      var collapsed = !!state.collapsed[section.key];
      var colorClass = sectionColorClass(section.key);

      var sectionLi = document.createElement("li");
      sectionLi.className = "section-group " + colorClass;

      var header = document.createElement("button");
      header.className = "section-header";
      header.setAttribute("aria-expanded", String(!collapsed));

      var headerLabel = document.createElement("span");
      headerLabel.className = "section-header-label";
      headerLabel.textContent = section.label;

      var chevron = document.createElement("span");
      chevron.className = "section-chevron" + (collapsed ? " collapsed" : "");
      chevron.textContent = "▾"; // ▾

      header.appendChild(headerLabel);
      header.appendChild(chevron);
      header.addEventListener("click", function () {
        state.collapsed[section.key] = !state.collapsed[section.key];
        render();
      });

      var body = document.createElement("ul");
      body.className = "section-body" + (collapsed ? " hidden" : "");
      section.items.forEach(function (item) {
        body.appendChild(buildItemRow(item));
      });

      sectionLi.appendChild(header);
      sectionLi.appendChild(body);
      els.list.appendChild(sectionLi);
    });
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // Mirrors waitForExpectedRunning below: polls until OnlyT's own reported
  // duration actually matches what was just sent, rather than trusting the
  // very next refresh (which can still be a request that was already in
  // flight before OnlyT finished applying the change).
  // Resolves true once confirmed, false if it gave up without ever seeing a
  // match — callers use that to tell a real confirmation apart from a silent
  // timeout (e.g. another device changing the same timer at the same time),
  // rather than just quietly reverting with no explanation.
  function waitForExpectedDuration(talkId, expectedSecs, attemptsLeft) {
    if (attemptsLeft === undefined) attemptsLeft = CONFIRM_ATTEMPTS;
    return refresh().then(function () {
      var item = getItemByTalkId(talkId);
      if (item && rawPlannedDuration(item) === expectedSecs) return true;
      if (attemptsLeft <= 0) return false;
      return wait(CONFIRM_INTERVAL_MS).then(function () {
        return waitForExpectedDuration(talkId, expectedSecs, attemptsLeft - 1);
      });
    });
  }

  function adjustDuration(item, deltaSeconds) {
    var talkId = item.talkId;
    var target = Math.max(0, plannedDuration(item) + deltaSeconds);
    // Held here, keyed by talkId rather than on the item object itself, so it
    // survives any poll that lands before OnlyT confirms the change (a poll
    // replaces every item object in state.items, which previously meant this
    // update could land on an object no longer shown on screen at all). The
    // timestamp alongside it is what clearStalePending() uses to notice if
    // this never gets cleared out (see that function for why).
    state.durationOverride[talkId] = target;
    state.durationOverrideSetAt[talkId] = Date.now();
    render();

    apiFetchRetrying("/timers/" + talkId + "/duration", {
      method: "POST",
      body: { deltaSeconds: deltaSeconds }
    }).then(function (resp) {
      var expected = (resp && typeof resp.newDurationSecs === "number") ? resp.newDurationSecs : target;
      state.durationOverride[talkId] = expected;
      render();
      return waitForExpectedDuration(talkId, expected);
    }).then(function (confirmed) {
      if (confirmed === false) {
        showActionBanner("OnlyT hasn't confirmed the new duration — it may have been changed from another device just now. Try again.");
      }
    }).catch(function (err) {
      // "Failed to fetch" (a TypeError) means the request never reached OnlyT at
      // all — a real connectivity problem, not OnlyT saying no. The "running
      // timer" explanation only applies to an actual HTTP rejection from OnlyT,
      // so don't show it for a plain network failure — that's just confusing.
      var explanation = isNetworkError(err)
        ? "Could not reach OnlyT: "
        : "Could not adjust duration (OnlyT may have rejected it — a running timer's duration can't be changed): ";
      showActionBanner(explanation + err.message);
      return refresh();
    }).then(function () {
      delete state.durationOverride[talkId];
      delete state.durationOverrideSetAt[talkId];
      render();
    });
  }

  // OnlyT can take a little while after a Start/Stop command before its own
  // internal status actually reflects the change (observed: a single refresh
  // straight after the command can still read the old state). So rather than
  // trusting the first check, this polls a few more times (see
  // CONFIRM_INTERVAL_MS/CONFIRM_ATTEMPTS above for why that interval matters)
  // until the real state matches what was just requested.
  // Resolves true once confirmed, false if it gave up without ever seeing a
  // match — see waitForExpectedDuration above for why that distinction matters.
  function waitForExpectedRunning(item, expectRunning, attemptsLeft) {
    if (attemptsLeft === undefined) attemptsLeft = CONFIRM_ATTEMPTS;
    return refresh().then(function () {
      if (isRunning(item) === expectRunning) return true;
      if (attemptsLeft <= 0) return false;
      return wait(CONFIRM_INTERVAL_MS).then(function () {
        return waitForExpectedRunning(item, expectRunning, attemptsLeft - 1);
      });
    });
  }

  function toggleRunning(item, currentlyRunning) {
    // The button disappears immediately (pending), with no guess at the outcome.
    // It only comes back — showing the real Start/Stop/Resume — once the status
    // OnlyT reports has actually caught up with the command just sent. Stored as
    // a timestamp, not just true/false, so a stuck one can be told apart from a
    // freshly-started one — see clearStalePending().
    state.pending[item.talkId] = Date.now();
    render();

    var path = "/timers/" + item.talkId;
    var req = currentlyRunning
      ? apiFetchRetrying(path, { method: "DELETE" })
      : apiFetchRetrying(path, { method: "POST" });
    req.then(function () {
      return waitForExpectedRunning(item, !currentlyRunning);
    }).then(function (confirmed) {
      if (confirmed === false) {
        showActionBanner("OnlyT hasn't confirmed the " + (currentlyRunning ? "stop" : "start") +
          " — another device may be controlling the same timer right now. Try again.");
      }
    }).catch(function (err) {
      showActionBanner("Could not " + (currentlyRunning ? "stop" : "start") + " timer: " + err.message);
    }).then(function () {
      delete state.pending[item.talkId];
      render();
    });
  }

  // Anchors a point-in-time reading from OnlyT (elapsed-so-far, target) to the
  // moment it arrived, so tickLiveCountdown() can keep counting smoothly in
  // between polls instead of only updating once every few seconds.
  function buildLiveClock(status) {
    if (!status || typeof status.talkId === "undefined") return null;
    if (typeof status.targetSeconds !== "number") return null;
    return {
      talkId: status.talkId,
      targetSeconds: status.targetSeconds,
      baseElapsed: parseElapsed(status.timeElapsed),
      syncedAt: Date.now(),
      isRunning: !!status.isRunning,
      isPaused: !!status.isPaused
    };
  }

  function tickLiveCountdown() {
    // The "LAST" completed-delta badge reuses the .live-wrap styling but has no
    // data-talk-id and must never be touched here — only the ticking ones.
    var nodes = els.list.querySelectorAll(".live-wrap[data-talk-id]");
    var clock = state.liveClock;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var matches = clock && String(clock.talkId) === node.getAttribute("data-talk-id");
      var show = matches && (clock.isRunning || clock.isPaused);
      if (!show) {
        node.classList.add("hidden");
        continue;
      }
      var elapsed = clock.baseElapsed + (clock.isRunning ? (Date.now() - clock.syncedAt) / 1000 : 0);
      var remaining = clock.targetSeconds - elapsed;
      var countdownEl = node.querySelector(".live-countdown");
      countdownEl.textContent = fmtSigned(remaining);
      countdownEl.className = "live-countdown" + (remaining <= 0 ? " overtime" : (remaining <= 30 ? " warn" : ""));
      node.classList.remove("hidden");
    }
  }

  function manualInputSecs() {
    var m = Number(els.manualMinutesInput.value) || 0;
    var s = Number(els.manualSecondsInput.value) || 0;
    return Math.max(0, m * 60 + s);
  }

  // Wall-clock based, like buildLiveClock/tickLiveCountdown: derives the
  // current remaining time from Date.now() rather than counting down ticks,
  // so a screen-off/backgrounded phone (which can suspend setInterval for an
  // unpredictable stretch) still shows the correct time the moment it's
  // looked at again, instead of a countdown that silently fell behind.
  function manualRemainingSecs() {
    if (!state.manual.hasStarted) return manualInputSecs();
    if (!state.manual.running) return state.manual.remainingAtStart;
    var elapsed = (Date.now() - state.manual.startedAt) / 1000;
    return state.manual.remainingAtStart - elapsed;
  }

  function manualStart() {
    if (state.manual.running) return;
    if (!state.manual.hasStarted || manualRemainingSecs() <= 0) {
      state.manual.remainingAtStart = manualInputSecs();
    }
    state.manual.hasStarted = true;
    state.manual.startedAt = Date.now();
    state.manual.running = true;
    tickManualTimer();
  }

  function manualPause() {
    if (!state.manual.running) return;
    state.manual.remainingAtStart = manualRemainingSecs();
    state.manual.running = false;
    tickManualTimer();
  }

  function manualReset() {
    state.manual.running = false;
    state.manual.hasStarted = false;
    tickManualTimer();
  }

  function tickManualTimer() {
    if (state.meetingMode !== "manual") return;
    var remaining = manualRemainingSecs();
    els.manualDisplay.textContent = remaining < 0 ? fmtSigned(remaining) : fmtDuration(remaining);
    els.manualDisplay.className = "manual-display" + (remaining <= 0 ? " overtime" : (remaining <= 30 ? " warn" : ""));
    els.manualStartBtn.classList.toggle("hidden", state.manual.running);
    els.manualPauseBtn.classList.toggle("hidden", !state.manual.running);
    els.manualMinutesInput.disabled = state.manual.running;
    els.manualSecondsInput.disabled = state.manual.running;
  }

  function refresh() {
    if (!hasValidConnection()) {
      state.items = [];
      render();
      return Promise.resolve();
    }
    // The automatic poll and an explicit post-tap refresh can overlap. If a slower,
    // older request resolves after a newer one, it must not overwrite the fresher
    // data it raced with — so each call is tagged, and only the latest one applies.
    var token = ++state.refreshToken;
    var prevStatus = state.status;
    return apiFetch("/timers").then(function (data) {
      if (token !== state.refreshToken) return; // a newer refresh has already landed
      var list = data && (data.timerInfo || data.items || data);
      state.items = Array.isArray(list) ? list : [];
      state.status = (data && data.status) || null;
      // Only mark a talk's LAST badge visible once we've actually watched it go
      // from running to stopped during this page load — never from OnlyT's own
      // leftover completedTimeSecs value from before the webapp was opened.
      if (prevStatus && prevStatus.isRunning && typeof prevStatus.talkId !== "undefined") {
        var stillRunningSame = state.status && state.status.isRunning &&
          String(state.status.talkId) === String(prevStatus.talkId);
        if (!stillRunningSame) {
          state.completedThisSession[prevStatus.talkId] = true;
        }
      }
      state.liveClock = buildLiveClock(state.status);
      showBanner(null);
      render();
    }).catch(function (err) {
      if (token !== state.refreshToken) return;
      // OnlyT's own rate limit on this endpoint (HTTP 503 "CLIENT_THROTTLED") is
      // a routine, self-recovering blip - the next poll a few seconds later
      // just works - not a real connection problem worth alarming the person
      // running the meeting over. Note quietly and let that next poll be the
      // retry, rather than showing a scary "Not connected" for something that's
      // already fixing itself.
      if (isThrottledError(err)) {
        console.warn("OnlyT throttled this poll (will retry next cycle): " + err.message);
        return;
      }
      showBanner("Not connected: " + err.message);
    });
  }

  function isThrottledError(err) {
    return /HTTP 503/.test(err.message) && /CLIENT[ _]THROTTLED/i.test(err.message);
  }

  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    var ms = Math.max(1, Number(state.settings.poll) || DEFAULTS.poll) * 1000;
    state.pollTimer = setInterval(refresh, ms);
  }

  function ringBell() {
    apiFetchRetrying("/bell", { method: "POST" }).catch(function (err) {
      showActionBanner("Could not ring bell: " + err.message);
    });
  }

  function openSettings() {
    els.ipInput.value = state.settings.ip;
    els.portInput.value = state.settings.port;
    els.stepInput.value = state.settings.step;
    els.pollInput.value = state.settings.poll;
    els.apiCodeInput.value = state.settings.apiCode;
    els.testResult.textContent = "";
    els.diagnosticResult.textContent = "";
    els.versionLabel.textContent = "Version " + APP_VERSION + " (built " + BUILD_DATE + ")";
    els.overlay.classList.remove("hidden");
  }

  function closeSettings() {
    els.overlay.classList.add("hidden");
  }

  function openAbout() {
    els.aboutOverlay.classList.remove("hidden");
  }

  function closeAbout() {
    els.aboutOverlay.classList.add("hidden");
  }

  function testConnection() {
    var tmp = {
      ip: els.ipInput.value.trim(),
      port: els.portInput.value.trim() || DEFAULTS.port
    };
    els.testResult.textContent = "Testing...";
    var url = "http://" + tmp.ip + ":" + tmp.port + "/api/v4/system";
    fetch(url).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      els.testResult.textContent = "Connected OK";
      els.testResult.style.color = "#3ba55d";
    }).catch(function (err) {
      els.testResult.textContent = "Failed: " + err.message;
      els.testResult.style.color = "#e0453f";
    });
  }

  // Pinpoints whether the duration-adjust request reaches OnlyT at all. An
  // earlier version of this test used a made-up talkId for every check, but
  // a made-up ID turned out to be its own confound: Start (POST, no body) to
  // a REAL item worked fine in the field, while this tool's bodyless POST to
  // a FAKE id was reported blocked - meaning OnlyT (or something in front of
  // it) likely mishandles an unrecognised id in a way that never responds,
  // which has nothing to do with the real bug. So this now uses an actual
  // loaded item's real talkId with deltaSeconds: 0 for the duration check -
  // a genuine zero-effect call down the exact same code path the real +/-
  // buttons use - and a manual OPTIONS request (never modifies anything, by
  // OnlyT's own design) to test whether that URL is reachable at all,
  // without the risk of a mismatched-id edge case or of an unwanted real
  // Start/Stop.
  function runNetworkDiagnostic() {
    if (!state.items.length) {
      els.diagnosticResult.textContent = "Switch to Weekday/Weekend Meeting first so a real agenda item is loaded to test against.";
      return;
    }
    els.diagnosticBtn.disabled = true;
    els.diagnosticResult.textContent = "Running...";
    var realId = state.items[0].talkId;
    var lines = [];

    function describe(promise) {
      return promise.then(function () {
        return "reached OnlyT (ok)";
      }).catch(function (err) {
        if (isNetworkError(err)) return "BLOCKED - request never reached OnlyT (" + err.message + ")";
        return "reached OnlyT (responded: " + err.message + ")";
      });
    }

    describe(apiFetch("/timers"))
      .then(function (result) {
        lines.push("1. GET /timers (baseline): " + result);
        return describe(apiFetch("/timers/" + realId + "/duration", { method: "OPTIONS" }));
      })
      .then(function (result) {
        lines.push("2. OPTIONS to the duration URL (never changes anything): " + result);
        return describe(apiFetch("/timers/" + realId + "/duration", {
          method: "POST",
          body: { deltaSeconds: 0 }
        }));
      })
      .then(function (result) {
        lines.push("3. The real duration call, zero-effect (deltaSeconds: 0): " + result);
        els.diagnosticResult.textContent = lines.join("\n");
        els.diagnosticBtn.disabled = false;
      });
  }

  function saveAndApply() {
    var s = {
      ip: els.ipInput.value.trim(),
      port: els.portInput.value.trim() || DEFAULTS.port,
      step: Number(els.stepInput.value) || DEFAULTS.step,
      poll: Number(els.pollInput.value) || DEFAULTS.poll,
      apiCode: els.apiCodeInput.value.trim()
    };
    saveSettings(s);
    closeSettings();
    refresh();
    startPolling();
  }

  function renderModeTabs() {
    var buttons = els.modeTabs.querySelectorAll(".mode-tab");
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      btn.classList.toggle("active", btn.getAttribute("data-mode") === state.meetingMode);
    }
  }

  // A manual tap overrides the auto day-based pick, but only for this page
  // load — nothing is saved, so the next time the app is opened it goes back
  // to auto-detecting from today's date rather than getting stuck on whatever
  // was last tapped.
  function setMeetingMode(mode) {
    if (mode === state.meetingMode) return;
    state.meetingMode = mode;
    renderModeTabs();
    render();
  }

  function clearAllLast() {
    state.completedThisSession = {};
    render();
  }

  function openClearConfirm() {
    els.clearConfirmOverlay.classList.remove("hidden");
  }

  function closeClearConfirm() {
    els.clearConfirmOverlay.classList.add("hidden");
  }

  els.settingsBtn.addEventListener("click", openSettings);
  els.closeSettingsBtn.addEventListener("click", closeSettings);
  els.testBtn.addEventListener("click", testConnection);
  els.manualStartBtn.addEventListener("click", manualStart);
  els.manualPauseBtn.addEventListener("click", manualPause);
  els.manualResetBtn.addEventListener("click", manualReset);
  els.manualMinutesInput.addEventListener("input", tickManualTimer);
  els.manualSecondsInput.addEventListener("input", tickManualTimer);
  els.diagnosticBtn.addEventListener("click", runNetworkDiagnostic);
  els.saveBtn.addEventListener("click", saveAndApply);
  els.bellBtn.addEventListener("click", ringBell);
  // Clearing is destructive (loses every stopped talk's timing note for the
  // session), so tapping the trash can asks first rather than clearing instantly.
  els.clearLastBtn.addEventListener("click", openClearConfirm);
  els.clearCancelBtn.addEventListener("click", closeClearConfirm);
  els.clearConfirmBtn.addEventListener("click", function () {
    clearAllLast();
    closeClearConfirm();
  });
  els.aboutBtn.addEventListener("click", openAbout);
  els.closeAboutBtn.addEventListener("click", closeAbout);
  els.modeTabs.addEventListener("click", function (e) {
    var btn = e.target.closest(".mode-tab");
    if (!btn) return;
    setMeetingMode(btn.getAttribute("data-mode"));
  });

  renderModeTabs();

  if (!hasValidConnection()) {
    openSettings();
  } else {
    refresh();
  }
  startPolling();
  setInterval(function () {
    tickLiveCountdown();
    tickManualTimer();
  }, 500);

  // The regular poll interval can itself be delayed by the same background
  // throttling that got a pending Start/Stop stuck (see clearStalePending
  // above) — so rather than wait for that to catch up on its own schedule,
  // grab a fresh refresh the moment the screen/tab is active again.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") refresh();
  });
})();
