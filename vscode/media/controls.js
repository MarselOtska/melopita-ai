(() => {
    const vscode = acquireVsCodeApi();
    const byId = id => document.getElementById(id);
    const install = document.querySelector('[data-action="install"]');
    const check = document.querySelector('[data-action="check"]');
    const checkLabel = check.textContent;
    const setup = document.querySelector('[data-action="setup"]');
    const hookRows = document.querySelectorAll("[data-hooks]");

    const defaults = byId("default"), follow = byId("follow");
    const sessions = byId("sessions"), more = byId("more");
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    const saved = vscode.getState() || {};
    let page = "live";
    let expanded = !!saved.expanded;
    // Names by agent id. The New labels stay until the user leaves the Agents tab.
    const fresh = new Map();
    const save = () => vscode.setState({ page, expanded });
    let newAgents = [];
    function markSeen() {
        if (page !== "agents" || document.hidden || !newAgents.length) return;
        vscode.postMessage({ action: "seen", agents: newAgents.map(agent => agent.id) });
        newAgents = [];
    }
    function selectTab(tab, focus = true) {
        if (page === "agents" && tab.id !== "agents-tab") {
            fresh.clear();
            for (const row of hookRows) row.querySelector(".new").hidden = true;
        }
        page = tab.getAttribute("aria-controls");
        for (const item of tabs) {
            const selected = item === tab;
            item.setAttribute("aria-selected", String(selected));
            item.tabIndex = selected ? 0 : -1;
            byId(item.getAttribute("aria-controls")).hidden = !selected;
        }
        if (focus) tab.focus();
        save();
        markSeen();
    }
    tabs.forEach((tab, index) => {
        tab.addEventListener("click", () => selectTab(tab));
        tab.addEventListener("keydown", event => {
            const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
            if (typeof next !== "number") return;
            event.preventDefault();
            selectTab(tabs[(next + tabs.length) % tabs.length]);
        });
    });
    for (const link of document.querySelectorAll("[data-page]")) {
        link.addEventListener("click", () => {
            selectTab(byId(link.dataset.page + "-tab"));
            if (link.id === "test-builds" || link.id === "cli-help" || link.id === "restart") {
                byId("versions-title").focus();
                byId("versions").scrollIntoView({ block: "nearest" });
            }
        });
    }
    selectTab(tabs.find(tab => tab.getAttribute("aria-controls") === saved.page) || tabs[0], false);
    more.addEventListener("click", () => {
        expanded = !expanded;
        updateFold();
        save();
    });

    // Target keys use base64url, so this value cannot be an agent or session.
    const inherit = ":default";
    follow.addEventListener("change", () => {
        follow.disabled = true;
        vscode.postMessage(follow.value === inherit ? { action: "inherit" } : { action: "follow", key: follow.value });
    });
    defaults.addEventListener("change", () => {
        defaults.disabled = true;
        vscode.postMessage({ action: "default", key: defaults.value });
    });

    document.addEventListener("click", event => {
        const button = event.target.closest("button");
        if (!button?.dataset.action || button.disabled) return;
        const { action, key } = button.dataset;
        if (button.getAttribute("role") === "switch") {
            button.disabled = true;
            vscode.postMessage({ action, enabled: button.getAttribute("aria-checked") !== "true" });
        } else {
            vscode.postMessage({ action, key });
        }
    });

    function updateFold() {
        sessions.classList.toggle("collapsed", !expanded);
        more.setAttribute("aria-expanded", String(expanded));
        more.textContent = expanded ? "Show fewer sessions" : "Show all sessions";
    }

    function renderSessions(rows, disabledLabel) {
        const previous = new Map(Array.from(sessions.children, el => [el.dataset.key, el]));
        for (const [index, row] of rows.entries()) {
            let button = previous.get(row.key);
            if (!button) {
                button = document.createElement("button");
                button.dataset.action = "follow";
                button.dataset.key = row.key;
                button.append(document.createElement("span"), document.createElement("small"), document.createElement("small"));
            }
            previous.delete(row.key);
            button.disabled = row.disabled;
            button.setAttribute("aria-pressed", String(row.selected));
            button.classList.toggle("child", row.child);
            button.classList.toggle("active", row.active);
            button.classList.toggle("older", row.older);
            button.dataset.agent = row.agent || "";
            button.firstChild.textContent = row.label;
            const detail = row.disabled ? disabledLabel : row.detail || "";
            const when = detail.match(/(?:^| · )(\d+[smhd] ago)$/);
            button.children[1].textContent = when?.[1] || "";
            button.lastChild.textContent = when ? detail.slice(0, when.index) : detail;
            button.title = [row.label, detail].filter(Boolean).join(" — ");
            if (sessions.children[index] !== button) sessions.insertBefore(button, sessions.children[index] || null);
        }
        for (const stale of previous.values()) stale.remove();
        byId("empty-sessions").hidden = !!rows.length;
        more.hidden = !rows.some(row => row.older);
        updateFold();
    }

    function renderOptions(select, rows, key, disabledLabel) {
        if (select.length !== rows.length || rows.some((row, i) => select.options[i].value !== row.key)) {
            select.replaceChildren(...rows.map(row => new Option(row.label, row.key)));
        }
        rows.forEach((row, i) => {
            const option = select.options[i];
            option.hidden = !!row.placeholder;
            option.disabled = row.disabled || !!row.placeholder;
            const label = row.disabled ? row.label + " · " + disabledLabel : row.label;
            if (option.text !== label) option.text = label;
        });
        select.value = key;
        select.title = select.selectedOptions[0]?.text || "";
    }

    function watch(id, enabled, pending) {
        const value = byId(id);
        value.textContent = enabled ? "ON" : "OFF";
        value.setAttribute("aria-checked", String(enabled));
        value.disabled = pending.includes(id);
    }

    function showBuild(id, version, build) {
        const row = byId(id);
        row.hidden = !version;
        if (!version) return;
        row.querySelector("span").textContent = version;
        const badge = row.querySelector("strong");
        badge.hidden = !build;
        badge.textContent = build?.channel || "";
        badge.classList.toggle("test", build?.channel === "Test");
        row.querySelector("small").textContent = [build?.name, build?.id && "#" + build.id].filter(Boolean).join(" · ");
    }

    function notice(tab, message, count = 0) {
        // The count replaces the warning dot, so a tab has one marker at a time.
        if (count) tab.dataset.count = count;
        else delete tab.dataset.count;
        tab.classList.toggle("attention", !!message);
        tab.title = message;
        tab.setAttribute("aria-label", [tab.textContent, message].filter(Boolean).join(" · "));
    }

    function renderAgents(data, busy) {
        const missing = [], known = new Set();
        newAgents = data.newAgents || [];
        for (const agent of newAgents) fresh.set(agent.id, agent.name);
        let detected = 0, review = false, cliNeeded = false;
        for (const row of hookRows) {
            const id = row.dataset.hooks;
            known.add(id);
            const hooks = data.hooks?.[id];
            row.hidden = !hooks;
            if (!hooks?.action && !hooks?.detail) fresh.delete(id);
            row.querySelector(".new").hidden = !fresh.has(id);
            const button = row.querySelector("button");
            if (!hooks) {
                missing.push(button.dataset.agentName);
                button.disabled = true;
                delete button.dataset.key;
                continue;
            }
            detected++;
            review ||= !!(hooks.detail || hooks.action);
            cliNeeded ||= !!hooks.needsUpdate || hooks.label === "CLI required";
            const status = row.querySelector(".hook-status");
            if (status.textContent !== hooks.label) status.textContent = hooks.label;
            status.classList.toggle("warning", !!(hooks.detail || hooks.action));
            const detail = row.querySelector(".hook-detail");
            detail.hidden = !hooks.detail;
            detail.textContent = hooks.detail || "";
            const command = row.querySelector(".hook-command");
            command.hidden = !hooks.command;
            command.textContent = hooks.command || "";
            button.parentElement.hidden = !hooks.action;
            button.textContent = hooks.action || "";
            button.setAttribute("aria-label", button.textContent + " · " + button.dataset.agentName);
            button.dataset.key = id + ":" + hooks.revision;
            button.disabled = busy || !hooks.action;
        }
        const other = new Set(data.rows.filter(r => r.session && r.agent && !known.has(r.agent)).map(r => r.agent));
        const checking = data.checkingAgents;
        const empty = !checking && !data.discoveryFailed && !detected && !other.size;
        const news = fresh.size && "New agent" + (fresh.size > 1 ? "s" : "") + " detected: " + [...fresh.values()].join(", ");
        const message = data.discoveryFailed ? "Couldn’t detect agents. Check the CLI in Settings."
            : checking ? "Looking for agents…" : empty ? "No agents detected. Install an agent to get started."
            : news ? news + ". Set up hooks to follow its activity."
            : "Hooks let Melopita receive activity from your agents.";
        if (byId("discovery").textContent !== message) byId("discovery").textContent = message;
        byId("other-agents").hidden = !other.size;
        byId("other-agents").textContent = "Other recent agents · " + [...other].join(", ");
        byId("missing").hidden = checking || data.discoveryFailed || !missing.length;
        byId("missing").querySelector("p").textContent = missing.join(", ");
        byId("cli-help").hidden = !cliNeeded && !data.discoveryFailed;
        setup.disabled = busy;
        const help = byId("agent-help");
        help.hidden = !empty && !data.discoveryFailed;
        help.textContent = empty ? "No agents detected. Set up agents" : "Agent detection unavailable. View agents";
        markSeen();
        notice(byId("agents-tab"), newAgents.length ? news
            : review ? "Check agent connections" : help.hidden ? "" : help.textContent, newAgents.length);
    }

    function renderVersions(data, busy) {
        showBuild("extension", "v" + data.version, data.extensionBuild);
        showBuild("listener", data.listener?.label, data.listener?.build);
        byId("reload").hidden = byId("restart").hidden = !data.listener;
        byId("cli").querySelector("dt").textContent = data.listener ? "Selected CLI" : "CLI in use";
        showBuild("cli", data.cli?.label || "Checking…", data.cli?.build);
        const bundled = data.cli?.bundled;
        showBuild("bundled", bundled && "v" + bundled.version, bundled?.build);
        const tests = [];
        if (data.extensionBuild?.channel === "Test") tests.push("Extension");
        if ((data.listener ?? data.cli)?.build?.channel === "Test") tests.push("CLI");
        byId("test-builds").hidden = !tests.length;
        byId("test-builds").textContent = "TEST · " + tests.join(" + ");
        const checking = data.pending.includes("check");
        const detail = checking ? "Checking versions…" : data.cli?.detail || "";
        if (byId("cli-detail").textContent !== detail) byId("cli-detail").textContent = detail;
        install.hidden = !data.cli?.action;
        install.textContent = data.cli?.action || "";
        install.disabled = check.disabled = busy;
        check.textContent = checking ? "Checking…" : checkLabel;
    }

    window.addEventListener("message", ({ data }) => {
        if (!Array.isArray(data?.rows)) return;
        if (byId("connection").textContent !== data.connection) byId("connection").textContent = data.connection;
        byId("connection").classList.toggle("connected", data.connected);
        const busy = data.pending.some(action => ["check", "hooks", "install", "setup"].includes(action));
        renderVersions(data, busy);
        renderAgents(data, busy);
        watch("editor", data.editor, data.pending);
        watch("terminal", data.terminal, data.pending);
        const warnings = [];
        if (!data.editor) warnings.push("Live edits off");
        if (!data.terminal) warnings.push("Terminal commands hidden");
        if (data.listener) warnings.push("Reload required");
        else if (data.cli?.action) warnings.push(data.cli.action);
        notice(byId("settings-tab"), warnings.join(" · "));
        byId("speed-value").textContent = data.speed;
        byId("speed").disabled = data.pending.includes("speed");
        byId("paused").hidden = data.editor;
        const modes = data.rows.filter(row => !row.session);
        const disabledLabel = data.checkingAgents ? "Checking…" : data.discoveryFailed ? "Unavailable" : "Not detected";
        const current = data.rows.find(row => row.selected);
        // Using the default and pinning the same agent are different choices.
        const defaultMode = modes.find(row => row.key === data.defaultKey);
        const choices = [...modes];
        if (defaultMode) choices.unshift({ ...defaultMode, key: inherit, label: data.inherited
            ? defaultMode.label + " (default)" : "Use default (" + defaultMode.label + ")" });
        if (current?.session) choices.unshift({ ...current, placeholder: true });
        renderOptions(follow, choices, data.inherited && defaultMode ? inherit : current?.key, disabledLabel);
        follow.disabled = !current;
        renderOptions(defaults, modes, data.defaultKey, disabledLabel);
        defaults.disabled = data.pending.includes("default");
        const rows = data.rows.filter(row => row.session);
        const active = rows.filter(row => row.active && !row.child && !row.disabled).length;
        byId("active").textContent = active ? active + " active" : "";
        renderSessions(rows, disabledLabel);
    });
    // Request fresh settings and sessions before starting the optional animation.
    vscode.postMessage({ action: "ready", width: document.documentElement.clientWidth });

    // The header bee looks at the pointer and blinks now and then.
    const bee = byId("bee");
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const eyes = Array.from(bee.querySelectorAll(".eye"), eye => ({
        eye, pupil: eye.querySelector(".pupil"), cx: +eye.dataset.cx, cy: +eye.dataset.cy, x: 0, y: 0, tx: 0, ty: 0
    }));
    let frame = 0, last = 0;
    const move = () => { if (!frame) frame = requestAnimationFrame(glide); };

    function glide(now) {
        frame = 0;
        // Ease by elapsed time so a throttled view still catches up quickly.
        const ease = still.matches ? 1 : 1 - Math.exp(-Math.min(last ? now - last : 16, 200) / 70);
        let moving = false;
        for (const e of eyes) {
            e.x += (e.tx - e.x) * ease;
            e.y += (e.ty - e.y) * ease;
            if (Math.hypot(e.tx - e.x, e.ty - e.y) > 0.01) moving = true;
            else { e.x = e.tx; e.y = e.ty; }
            e.pupil.setAttribute("transform", `translate(${e.x.toFixed(3)} ${e.y.toFixed(3)})`);
        }
        // Start the next glide from a fresh frame instead of the idle gap.
        last = moving ? now : 0;
        if (moving) move();
    }

    document.addEventListener("pointermove", ({ clientX, clientY }) => {
        const box = bee.getBoundingClientRect();
        const unit = box.width / 16;
        for (const e of eyes) {
            // Each eye aims on its own, so the bee goes cross-eyed up close.
            const dx = clientX - (box.left + e.cx * unit), dy = clientY - (box.top + e.cy * unit);
            const distance = Math.hypot(dx, dy) || 1;
            const reach = Math.min(1, distance / (4 * box.width));
            e.tx = dx / distance * reach;
            e.ty = dy / distance * reach * 0.8;
        }
        move();
    });
    document.documentElement.addEventListener("pointerleave", () => {
        for (const e of eyes) e.tx = e.ty = 0;
        move();
    });

    function blink() {
        if (!still.matches && !document.hidden) {
            for (const e of eyes) e.eye.setAttribute("transform", `translate(0 ${e.cy}) scale(1 0.12) translate(0 ${-e.cy})`);
            setTimeout(() => eyes.forEach(e => e.eye.removeAttribute("transform")), 130);
        }
        setTimeout(blink, 2500 + Math.random() * 4500);
    }
    setTimeout(blink, 1800);

    // Focus, terminal commands and opening the panel trigger immediate discovery.
    // Keep a slow fallback for an external install while this window stays focused.
    setInterval(() => { if (!document.hidden) vscode.postMessage({ action: "discover" }); }, 60000);
})();
