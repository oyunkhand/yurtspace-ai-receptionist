// Demo page: shows the number, triggers "Call me", and renders the live call feed (SSE).
const $ = (s) => document.querySelector(s);

const info = await fetch("/api/info").then((r) => r.json()).catch(() => ({}));
const phone = $("#phone");
if (info.phone) {
  const d = info.phone.replace(/^\+1/, "");
  phone.textContent = info.phone.startsWith("+1") ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : info.phone;
  phone.href = `tel:${info.phone}`;
} else {
  phone.textContent = "not set up yet";
}

const messages = {
  invalid_phone: "That doesn't look like a phone number.",
  country_not_supported: "Demo calls go to US and Canadian numbers only.",
  number_type_not_supported: "Please use a mobile or landline number.",
  number_limit: "This number has had its demo calls for today.",
  ip_limit: "Too many demo calls from here today.",
  daily_limit: "The demo has used today's calls. Please dial the number instead.",
  call_failed: "Couldn't place the call. Please try again or dial the number.",
};
$("#callme").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const button = form.querySelector("button");
  const status = $("#callme-status");
  button.disabled = true;
  status.textContent = "Calling…";
  const res = await fetch("/api/call-me", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: form.phone.value, website: form.website.value }) });
  const body = await res.json().catch(() => ({}));
  status.textContent = res.ok ? "Your phone should ring in a few seconds." : messages[body.error] ?? "Something went wrong.";
  button.disabled = false;
});

// ─── Live feed ───────────────────────────────────────────────────────────
const calls = new Map();
const list = $("#calls");
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function box(e) {
  let b = calls.get(e.callSid);
  if (!b) {
    list.querySelector(".empty")?.remove();
    b = el("article", "callbox");
    const head = el("header");
    head.append(el("span", "", "Call"), el("span", "", time(e.at)));
    b.append(head);
    calls.set(e.callSid, b);
    list.prepend(b);
  }
  return b;
}

function short(v) {
  const s = JSON.stringify(v);
  return s.length > 140 ? `${s.slice(0, 140)}…` : s;
}

function render(e) {
  const b = box(e);
  switch (e.type) {
    case "call_started":
      b.querySelector("header span").textContent = `${e.direction === "outbound" ? "Outbound" : "Inbound"} · ${e.caller}${e.known ? " · returning client" : ""}`;
      break;
    case "caller":
      b.append(el("p", "line caller", e.text));
      break;
    case "agent":
      if (e.interrupted) {
        const last = [...b.querySelectorAll(".line.agent")].at(-1);
        if (last) last.classList.add("cut");
      } else b.append(el("p", "line agent", e.text));
      break;
    case "tool":
      b.append(el("div", `chip${e.isError ? " err" : ""}`, `⚙ ${e.name} ${short(e.input)} → ${short(e.result)} · ${e.ms}ms`));
      break;
    case "language":
      b.append(el("div", "chip", `🌐 language → ${e.language}`));
      break;
    case "sms":
      b.append(el("div", "chip", `💬 text sent to caller (${e.reason})`));
      break;
    case "call_ended": {
      const o = el("div", "outcome");
      o.append(el("b", "", e.outcome), document.createTextNode(` · ${e.seconds}s — ${e.summary}`));
      b.append(o);
      break;
    }
  }
  b.scrollIntoView({ block: "nearest" });
}

const dot = $("#dot");
const source = new EventSource("/api/events");
source.onopen = () => dot.classList.add("on");
source.onerror = () => dot.classList.remove("on");
source.onmessage = (m) => render(JSON.parse(m.data));
