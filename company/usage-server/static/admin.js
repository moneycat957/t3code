"use strict";

const $ = (selector) => document.querySelector(selector);
const state = { from: "", to: "", summary: null, people: [] };

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
  );
}

function fmtTokens(value) {
  const n = Number(value || 0);
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  return n.toLocaleString("zh-CN");
}

function fmtExact(value) {
  return Number(value || 0).toLocaleString("zh-CN");
}

function fmtTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function total(row) {
  return Number(row.input_tokens || 0) + Number(row.output_tokens || 0);
}

function isoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  date.setDate(date.getDate() + days);
  return isoDate(date);
}

function daysBetween(from, to) {
  const list = [];
  for (let day = from; day <= to && list.length < 401; day = addDays(day, 1)) list.push(day);
  return list;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data.error === "login_required") {
    showLogin();
    throw new Error(data.message || "请先登录");
  }
  if (!response.ok) throw new Error(data.message || `请求失败（${response.status}）`);
  return data;
}

function showLogin() {
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#password").focus();
}

async function showApp() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  if (!state.from) setRange("7");
  await Promise.all([loadSummary(), loadPeople(), loadRelay()]);
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#login-error").textContent = "";
  try {
    await api("api/login", {
      method: "POST",
      body: JSON.stringify({ password: $("#password").value }),
    });
    $("#password").value = "";
    await showApp();
  } catch (error) {
    $("#login-error").textContent = error.message;
  }
});

$("#logout").addEventListener("click", async () => {
  await api("api/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

function setRange(kind) {
  const today = isoDate(new Date());
  let from = today;
  let to = today;
  if (kind === "7") from = addDays(today, -6);
  else if (kind === "30") from = addDays(today, -29);
  else if (kind === "month") from = `${today.slice(0, 8)}01`;
  else if (kind === "lastmonth") {
    const firstThisMonth = `${today.slice(0, 8)}01`;
    to = addDays(firstThisMonth, -1);
    from = `${to.slice(0, 8)}01`;
  }
  state.from = from;
  state.to = to;
  $("#from").value = from;
  $("#to").value = to;
  document.querySelectorAll("[data-range]").forEach((button) => {
    button.classList.toggle("active", button.dataset.range === kind);
  });
  updateExportLink();
}

function updateExportLink() {
  $("#export").href = `api/export.csv?from=${state.from}&to=${state.to}`;
}

document.querySelectorAll("[data-range]").forEach((button) => {
  button.addEventListener("click", () => {
    setRange(button.dataset.range);
    loadSummary();
  });
});

for (const id of ["#from", "#to"]) {
  $(id).addEventListener("change", () => {
    if (!$("#from").value || !$("#to").value) return;
    state.from = $("#from").value;
    state.to = $("#to").value;
    document
      .querySelectorAll("[data-range]")
      .forEach((button) => button.classList.remove("active"));
    updateExportLink();
    loadSummary();
  });
}

async function loadSummary() {
  try {
    const data = await api(`api/summary?from=${state.from}&to=${state.to}`);
    state.summary = data;
    renderKpis(data);
    renderChart(data);
    renderPeopleTable(data);
    renderMatrix(data);
    renderModels(data);
  } catch (error) {
    $("#kpis").innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}

function renderKpis(data) {
  const sum = (key) => data.people.reduce((acc, row) => acc + Number(row[key] || 0), 0);
  const active = data.people.filter((row) => total(row) > 0).length;
  const tiles = [
    ["总 token", fmtTokens(sum("input_tokens") + sum("output_tokens"))],
    ["输入（含缓存）", fmtTokens(sum("input_tokens"))],
    ["其中缓存命中", fmtTokens(sum("cached_input_tokens"))],
    ["输出", fmtTokens(sum("output_tokens"))],
    ["对话轮次", fmtExact(sum("turns"))],
    ["有用量的人数", `${active} / ${data.people.length}`],
  ];
  $("#kpis").innerHTML = tiles
    .map(
      ([label, value]) =>
        `<div class="kpi"><div class="label">${label}</div><div class="value">${value}</div></div>`,
    )
    .join("");
}

function niceMax(value) {
  if (value <= 0) return 1;
  const exponent = Math.pow(10, Math.floor(Math.log10(value)));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * exponent >= value) return step * exponent;
  }
  return 10 * exponent;
}

function renderChart(data) {
  const container = $("#chart");
  const days = daysBetween(data.from, data.to);
  const byDay = new Map(
    days.map((day) => [
      day,
      { day, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, turns: 0 },
    ]),
  );
  for (const row of data.daily) {
    const entry = byDay.get(row.day);
    if (!entry) continue;
    entry.input_tokens += Number(row.input_tokens || 0);
    entry.cached_input_tokens += Number(row.cached_input_tokens || 0);
    entry.output_tokens += Number(row.output_tokens || 0);
    entry.turns += Number(row.turns || 0);
  }
  const series = [...byDay.values()];
  const maxValue = Math.max(0, ...series.map(total));
  if (maxValue === 0) {
    container.innerHTML = `<div class="empty">这段时间还没有用量。</div>`;
    return;
  }
  const margin = { top: 8, right: 8, bottom: 24, left: 64 };
  const height = 220;
  const minSlot = 10;
  const width = Math.max(
    container.clientWidth || 600,
    margin.left + margin.right + days.length * minSlot,
  );
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const slot = plotWidth / days.length;
  const gap = Math.max(2, slot * 0.25);
  const barWidth = Math.max(2, slot - gap);
  const yMax = niceMax(maxValue);
  const y = (value) => margin.top + plotHeight - (value / yMax) * plotHeight;

  const parts = [];
  for (let i = 0; i <= 4; i += 1) {
    const value = (yMax / 4) * i;
    const yy = y(value);
    parts.push(
      `<line class="grid" x1="${margin.left}" x2="${width - margin.right}" y1="${yy}" y2="${yy}" />`,
    );
    parts.push(
      `<text class="axis" x="${margin.left - 8}" y="${yy + 4}" text-anchor="end">${fmtTokens(value)}</text>`,
    );
  }
  const labelEvery = Math.ceil(days.length / Math.max(1, Math.floor(plotWidth / 56)));
  series.forEach((entry, index) => {
    const x = margin.left + index * slot + gap / 2;
    const value = total(entry);
    const top = y(value);
    const barHeight = margin.top + plotHeight - top;
    const radius = Math.min(4, barWidth / 2, barHeight);
    if (value > 0) {
      const bottom = margin.top + plotHeight;
      const path = [
        `M${x},${bottom}`,
        `V${top + radius}`,
        `Q${x},${top} ${x + radius},${top}`,
        `H${x + barWidth - radius}`,
        `Q${x + barWidth},${top} ${x + barWidth},${top + radius}`,
        `V${bottom}`,
        "Z",
      ].join(" ");
      parts.push(
        `<rect class="bar-hit" data-index="${index}" x="${margin.left + index * slot}" y="${margin.top}" width="${slot}" height="${plotHeight}" />`,
      );
      parts.push(`<path class="bar" d="${path}" />`);
    } else {
      parts.push(
        `<rect class="bar-hit" data-index="${index}" x="${margin.left + index * slot}" y="${margin.top}" width="${slot}" height="${plotHeight}" />`,
      );
    }
    if (index % labelEvery === 0) {
      parts.push(
        `<text class="axis" x="${x + barWidth / 2}" y="${height - 6}" text-anchor="middle">${entry.day.slice(5)}</text>`,
      );
    }
  });
  container.innerHTML = `<svg width="${width}" height="${height}" role="img" aria-label="每日总 token 柱状图">${parts.join("")}</svg>`;

  const tooltip = $("#tooltip");
  container.querySelectorAll(".bar-hit").forEach((hit) => {
    hit.addEventListener("mousemove", (event) => {
      const entry = series[Number(hit.dataset.index)];
      tooltip.innerHTML = `
        <div class="t-title">${entry.day}</div>
        <div class="t-row"><span>总 token</span><span>${fmtExact(total(entry))}</span></div>
        <div class="t-row"><span>输入（含缓存）</span><span>${fmtExact(entry.input_tokens)}</span></div>
        <div class="t-row"><span>其中缓存命中</span><span>${fmtExact(entry.cached_input_tokens)}</span></div>
        <div class="t-row"><span>输出</span><span>${fmtExact(entry.output_tokens)}</span></div>
        <div class="t-row"><span>对话轮次</span><span>${fmtExact(entry.turns)}</span></div>`;
      tooltip.hidden = false;
      const rect = tooltip.getBoundingClientRect();
      const left = Math.min(event.clientX + 12, window.innerWidth - rect.width - 8);
      const top = Math.max(8, event.clientY - rect.height - 12);
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
    });
    hit.addEventListener("mouseleave", () => {
      tooltip.hidden = true;
    });
  });
}

function renderPeopleTable(data) {
  const rows = data.people
    .map(
      (row) => `<tr class="${row.disabled ? "disabled" : ""}">
        <td>${escapeHtml(row.name)}</td>
        <td class="text muted">${escapeHtml(row.note)}</td>
        <td title="${fmtExact(total(row))}">${fmtTokens(total(row))}</td>
        <td title="${fmtExact(row.input_tokens)}">${fmtTokens(row.input_tokens)}</td>
        <td title="${fmtExact(row.cached_input_tokens)}">${fmtTokens(row.cached_input_tokens)}</td>
        <td title="${fmtExact(row.output_tokens)}">${fmtTokens(row.output_tokens)}</td>
        <td>${fmtExact(row.turns)}</td>
        <td class="muted">${fmtTime(row.last_seen_at)}</td>
      </tr>`,
    )
    .join("");
  $("#people-table").innerHTML = `
    <thead><tr><th>姓名</th><th class="text">备注</th><th>总 token</th><th>输入（含缓存）</th><th>缓存命中</th><th>输出</th><th>轮次</th><th>最后在线</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="8" class="muted">还没有人员，先在下方新增。</td></tr>`}</tbody>`;
}

function renderMatrix(data) {
  const days = daysBetween(data.from, data.to);
  if (days.length > 62) {
    $("#matrix-table").innerHTML =
      `<tbody><tr><td class="muted">范围超过 62 天，这张表不显示，请缩短范围或导出 CSV。</td></tr></tbody>`;
    return;
  }
  const cells = new Map();
  for (const row of data.daily) cells.set(`${row.person_id}|${row.day}`, row);
  const head = days.map((day) => `<th>${day.slice(5)}</th>`).join("");
  const body = data.people
    .map((person) => {
      const tds = days
        .map((day) => {
          const row = cells.get(`${person.id}|${day}`);
          return row
            ? `<td title="${fmtExact(total(row))}">${fmtTokens(total(row))}</td>`
            : `<td class="muted">·</td>`;
        })
        .join("");
      return `<tr><td>${escapeHtml(person.name)}</td>${tds}</tr>`;
    })
    .join("");
  $("#matrix-table").innerHTML =
    `<thead><tr><th>姓名</th>${head}</tr></thead><tbody>${body}</tbody>`;
}

function renderModels(data) {
  const rows = data.models
    .map(
      (row) => `<tr>
        <td>${escapeHtml(row.provider)}</td>
        <td class="text">${escapeHtml(row.model)}</td>
        <td title="${fmtExact(total(row))}">${fmtTokens(total(row))}</td>
        <td title="${fmtExact(row.input_tokens)}">${fmtTokens(row.input_tokens)}</td>
        <td title="${fmtExact(row.output_tokens)}">${fmtTokens(row.output_tokens)}</td>
        <td>${fmtExact(row.turns)}</td>
      </tr>`,
    )
    .join("");
  $("#model-table").innerHTML = `
    <thead><tr><th>提供方</th><th class="text">模型</th><th>总 token</th><th>输入（含缓存）</th><th>输出</th><th>轮次</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="6" class="muted">这段时间没有用量。</td></tr>`}</tbody>`;
}

async function loadPeople() {
  try {
    const data = await api("api/people");
    state.people = data.people;
    renderPeopleAdmin();
  } catch (error) {
    $("#people-admin").innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}

function relayBadge(device) {
  if (!device.relay_receiver) return "";
  if (!device.relay_fingerprint)
    return '<span class="badge">接收接力：等这台电脑打开 T3 Code</span>';
  return `<span class="badge" title="和这台电脑「对话接力」窗口里显示的指纹一致才对">接收接力 · 指纹 ${escapeHtml(device.relay_fingerprint)}</span>`;
}

function renderPeopleAdmin() {
  if (state.people.length === 0) {
    $("#people-admin").innerHTML = `<p class="hint">还没有人员。</p>`;
    return;
  }
  $("#people-admin").innerHTML = state.people
    .map((person) => {
      const activeDevices = person.devices.filter((device) => !device.revoked).length;
      const devices = person.devices
        .map(
          (device) => `<li>
            ${escapeHtml(device.device_name || "未命名设备")} · ${escapeHtml(device.os)} · 版本 ${escapeHtml(device.app_version || "?")}
            · 最后在线 ${fmtTime(device.last_seen_at)}
            ${device.revoked ? '<span class="badge off">已移除</span>' : ""}
            ${relayBadge(device)}
            <button type="button" data-device="${device.id}" data-action="${device.revoked ? "restore" : "revoke"}">${device.revoked ? "恢复" : "移除"}</button>
            ${device.revoked && !device.relay_receiver ? "" : `<button type="button" data-device="${device.id}" data-action="${device.relay_receiver ? "relay-off" : "relay-on"}">${device.relay_receiver ? "取消接收接力" : "设为接收接力"}</button>`}
          </li>`,
        )
        .join("");
      return `<div class="person">
        <div class="person-head">
          <span class="name">${escapeHtml(person.name)}</span>
          ${person.note ? `<span class="muted">${escapeHtml(person.note)}</span>` : ""}
          <code>${escapeHtml(person.code)}</code>
          <span class="badge">设备 ${activeDevices}/${person.max_devices}</span>
          ${person.disabled ? '<span class="badge off">已停用</span>' : ""}
          <button type="button" data-person="${person.id}" data-action="${person.disabled ? "enable" : "disable"}" class="${person.disabled ? "" : "danger"}">${person.disabled ? "启用" : "停用"}</button>
          <button type="button" data-person="${person.id}" data-action="regenerate-code">换新激活码</button>
        </div>
        ${devices ? `<ul class="devices">${devices}</ul>` : `<p class="hint">还没有设备激活。</p>`}
      </div>`;
    })
    .join("");
}

$("#people-admin").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  try {
    if (button.dataset.person) {
      const person = state.people.find((p) => String(p.id) === button.dataset.person);
      if (
        action === "disable" &&
        !confirm(`停用「${person.name}」？停用后他的所有设备都会停止上报，需要重新激活。`)
      )
        return;
      if (
        action === "regenerate-code" &&
        !confirm(`给「${person.name}」换一个新激活码？旧激活码立即失效，已激活的设备不受影响。`)
      )
        return;
      const result = await api(`api/people/${button.dataset.person}/${action}`, {
        method: "POST",
        body: "{}",
      });
      if (result.code)
        $("#add-result").innerHTML =
          `「${escapeHtml(person.name)}」的新激活码：<code>${escapeHtml(result.code)}</code>`;
    } else if (button.dataset.device) {
      if (action === "revoke" && !confirm("移除这台设备？它下次启动时需要重新输入激活码。")) return;
      if (
        action === "relay-on" &&
        !confirm("让这台电脑接收同事发来的对话接力？之后同事发送的对话，这台电脑都能打开。")
      )
        return;
      if (
        action === "relay-off" &&
        !confirm("取消这台电脑的接收接力？它将收不到新的接力，密钥也会重新登记。")
      )
        return;
      await api(`api/devices/${button.dataset.device}/${action}`, { method: "POST", body: "{}" });
    }
    await Promise.all([loadPeople(), loadSummary()]);
  } catch (error) {
    alert(error.message);
  }
});

$("#add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    name: form.name.value.trim(),
    note: form.note.value.trim(),
    maxDevices: Number(form.maxDevices.value || 3),
  };
  try {
    const result = await api("api/people", { method: "POST", body: JSON.stringify(payload) });
    $("#add-result").innerHTML =
      `已新增「${escapeHtml(result.person.name)}」，激活码：<code>${escapeHtml(result.person.code)}</code>（发给本人，在 T3 Code 第一次启动时输入）`;
    form.reset();
    form.maxDevices.value = 3;
    await Promise.all([loadPeople(), loadSummary()]);
  } catch (error) {
    $("#add-result").innerHTML = `<span class="error">${escapeHtml(error.message)}</span>`;
  }
});

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

async function loadRelay() {
  try {
    renderRelay(await api("api/relay"));
  } catch (error) {
    $("#relay-summary").innerHTML = `<span class="error">${escapeHtml(error.message)}</span>`;
  }
}

function renderRelay(data) {
  $("#relay-summary").textContent = data.enabled
    ? `已用 ${fmtSize(data.usedBytes)} / ${fmtSize(data.totalBytes)}。内容在同事电脑上已经加密，这里看不到标题和内容；30 天后自动删除。`
    : "服务器还没有开启对话接力（缺少 T3USAGE_RELAY_SIGNING_KEY）。";
  const rows = data.packages
    .map(
      (row) => `<tr>
        <td>${escapeHtml(row.person_name)}</td>
        <td class="text muted">${escapeHtml(row.device_name)}</td>
        <td>${fmtTime(row.created_at)}</td>
        <td>${fmtSize(row.size_bytes)}</td>
        <td>${row.ready ? (row.restored_at ? `已恢复 ${fmtTime(row.restored_at)}` : "等待恢复") : `还在上传 ${Math.floor((row.received_bytes / row.size_bytes) * 100)}%`}</td>
        <td class="muted">${fmtTime(new Date(row.expires_at * 1000).toISOString())}</td>
        <td><button type="button" class="danger" data-relay="${escapeHtml(row.id)}">删除</button></td>
      </tr>`,
    )
    .join("");
  $("#relay-table").innerHTML = `
    <thead><tr><th>发送人</th><th class="text">设备</th><th>时间</th><th>大小</th><th>状态</th><th>到期</th><th></th></tr></thead>
    <tbody>${rows || `<tr><td colspan="7" class="muted">现在没有接力包。</td></tr>`}</tbody>`;
}

$("#relay-table").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-relay]");
  if (!button || !confirm("删除这个接力包？删除后接收人不能再恢复它。")) return;
  try {
    await api(`api/relay/${button.dataset.relay}/delete`, { method: "POST", body: "{}" });
  } catch (error) {
    alert(error.message);
  }
  await loadRelay();
});

window.addEventListener("resize", () => {
  if (state.summary) renderChart(state.summary);
});

api("api/me")
  .then((data) => (data.loggedIn ? showApp() : showLogin()))
  .catch(() => showLogin());
