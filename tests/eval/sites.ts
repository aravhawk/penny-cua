/** Twenty small fake sites for the eval: forms, multi-page flows, canvas-like widgets and div soup. */

export type Kind = "form" | "multipage" | "canvas" | "soup";

export interface EvalTask {
  id: string;
  kind: Kind;
  prompt: string;
  /** Page title the site shows once the goal is reached. */
  expectTitle: string;
  /** For unlabelled widgets: the element id a vision helper would point at. */
  target?: string;
  /** Form fields by label, or the wizard's answers by step. */
  fill?: Record<string, string | boolean>;
  steps?: Array<Record<string, string | boolean>>;
}

const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const html = (title: string, body: string): string => `<html><title>${esc(title)}</title><body style="font:16px sans-serif">${body}</body></html>`;
const hidden = (q: URLSearchParams, skip: string[] = []): string => [...q].filter(([k]) => !skip.includes(k)).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");

interface Field {
  label: string;
  name: string;
  kind: "text" | "textarea" | "select" | "checkbox" | "radio";
  options?: string[];
}

const control = (f: Field): string => {
  if (f.kind === "textarea") return `<label>${f.label} <textarea name="${f.name}"></textarea></label><br>`;
  if (f.kind === "select") return `<label>${f.label} <select name="${f.name}"><option value="">Choose</option>${(f.options ?? []).map((o) => `<option>${o}</option>`).join("")}</select></label><br>`;
  if (f.kind === "checkbox") return `<label><input type="checkbox" name="${f.name}" value="yes"> ${f.label}</label><br>`;
  if (f.kind === "radio") return (f.options ?? []).map((o) => `<label><input type="radio" name="${f.name}" value="${o}"> ${o}</label>`).join(" ") + "<br>";
  return `<label>${f.label} <input name="${f.name}"></label><br>`;
};

const FORMS: Record<string, { fields: Field[]; submit: string; banner?: boolean; required: Record<string, string> }> = {
  "f-contact": { fields: [{ label: "Your name", name: "n", kind: "text" }, { label: "Email address", name: "e", kind: "text" }, { label: "Message", name: "m", kind: "textarea" }], submit: "Send", required: { n: "Ann Lee", e: "ann@example.com", m: "Hello there" } },
  "f-signup": { fields: [{ label: "Full name", name: "n", kind: "text" }, { label: "Email", name: "e", kind: "text" }, { label: "Plan", name: "p", kind: "select", options: ["Free", "Pro"] }, { label: "Accept terms", name: "t", kind: "checkbox" }], submit: "Register", required: { n: "Ann Lee", e: "ann@example.com", p: "Pro", t: "yes" } },
  "f-survey": { fields: [{ label: "Satisfaction", name: "s", kind: "radio", options: ["Poor", "Good", "Great"] }, { label: "Subscribe to updates", name: "u", kind: "checkbox" }, { label: "Comments", name: "c", kind: "textarea" }], submit: "Submit survey", required: { s: "Great", u: "yes", c: "Nice work" } },
  "f-long": { fields: ["First name", "Last name", "Street", "City", "State", "ZIP code", "Phone", "Company"].map((label, i) => ({ label, name: `f${i}`, kind: "text" as const })), submit: "Continue", required: { f0: "Ann", f1: "Lee", f2: "1 Main St", f3: "Springfield", f4: "IL", f5: "62704", f6: "5551234", f7: "Acme" } },
  "f-banner": { fields: [{ label: "Email", name: "e", kind: "text" }, { label: "Topic", name: "t", kind: "select", options: ["Sales", "Support"] }], submit: "Subscribe", banner: true, required: { e: "ann@example.com", t: "Support" } },
  "f-selects": { fields: [{ label: "Country", name: "c", kind: "select", options: ["Canada", "Mexico"] }, { label: "Size", name: "s", kind: "select", options: ["Small", "Large"] }, { label: "Colour", name: "k", kind: "select", options: ["Red", "Blue"] }, { label: "Gift wrap", name: "g", kind: "checkbox" }, { label: "Delivery date", name: "d", kind: "text" }], submit: "Order", required: { c: "Canada", s: "Large", k: "Blue", g: "yes", d: "2026-12-24" } },
};

const unlabelled = (ids: string[], style: (id: string, i: number) => string): string => ids.map((id, i) => `<div id="${id}" onclick="document.title='picked ${id}'" style="${style(id, i)};cursor:pointer"></div>`).join("");

const WIDGETS: Record<string, { ids: string[]; style: (id: string, i: number) => string }> = {
  "c-seats": { ids: ["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3"], style: (_id, i) => `display:inline-block;width:36px;height:36px;margin:4px;background:${i % 2 ? "#7a7" : "#aaa"}` },
  "c-colours": { ids: ["sw0", "sw1", "sw2", "sw3", "sw4", "sw5"], style: (_id, i) => `display:inline-block;width:40px;height:40px;margin:4px;background:${["#c00", "#0a0", "#00c", "#cc0", "#0cc", "#c0c"][i]}` },
  "c-stars": { ids: ["star1", "star2", "star3", "star4", "star5"], style: () => "display:inline-block;width:30px;height:30px;margin:3px;background:gold;clip-path:polygon(50% 0,61% 35%,98% 35%,68% 57%,79% 91%,50% 70%,21% 91%,32% 57%,2% 35%,39% 35%)" },
  "c-grid": { ids: ["g00", "g01", "g02", "g10", "g11", "g12", "g20", "g21", "g22"], style: () => "display:inline-block;width:50px;height:50px;margin:2px;border:1px solid #333" },
  "c-track": { ids: ["seg1", "seg2", "seg3", "seg4", "seg5"], style: (_id, i) => `display:inline-block;width:60px;height:24px;background:hsl(${i * 40},60%,60%)` },
};

const ICON_BARS: Record<string, string[]> = {
  "s-icons-a": ["x9f1", "q3z7", "m2k8", "p0w4", "t5v6"],
  "s-icons-b": ["b71c", "e4d9", "n8h2", "r6y3", "u1j5", "a9s0"],
  "s-cards": ["card-k1", "card-z4", "card-m9"],
};

function soupLabelled(): string {
  return '<div class="a1"><div class="b2"><div class="c3"><span class="q7" onclick="document.title=\'soup ok\'">Continue</span></div></div></div><div class="a1"><div class="b2"><span class="z9">Cancel</span></div></div>';
}

export function renderPage(path: string, q: URLSearchParams): string | undefined {
  const [, , id = "", step = ""] = path.split("/");
  const form = FORMS[id];
  if (form) {
    if (step === "done") return html(Object.entries(form.required).every(([k, v]) => q.get(k) === v) ? `Done ${id}` : "Incomplete", "<h1>Result</h1>");
    const banner = form.banner ? '<div id="cookies">We use cookies <button onclick="document.getElementById(\'cookies\').remove()">Accept cookies</button></div>' : "";
    return html(id, `${banner}<form action="/t/${id}/done">${form.fields.map(control).join("")}<button>${form.submit}</button></form>`);
  }
  const widget = WIDGETS[id];
  if (widget) return html(id, unlabelled(widget.ids, widget.style));
  const bar = ICON_BARS[id];
  if (bar) return html(id, unlabelled(bar, (_i, n) => `display:inline-block;width:32px;height:32px;margin:4px;border-radius:6px;background:hsl(${n * 55},50%,55%)`));
  if (id === "s-text") return html(id, soupLabelled());
  if (id === "m-wizard2" || id === "m-wizard3") {
    const total = id === "m-wizard2" ? 2 : 3;
    const n = Number(step || "1");
    if (n > total) return html(Object.entries({ a1: "Ann", a2: "Lee", a3: "Springfield" }).slice(0, total).every(([k, v]) => q.get(k) === v) ? `Done ${id}` : "Incomplete", "<h1>Result</h1>");
    const label = ["First name", "Last name", "City"][n - 1] ?? "Answer";
    return html(`${id} step ${n}`, `<form action="/t/${id}/${n + 1}">${hidden(q)}<label>${label} <input name="a${n}"></label><button>${n === total ? "Finish" : "Next"}</button></form>`);
  }
  if (id === "m-pages") {
    if (step === "item") return html(`Item ${q.get("n") ?? ""}`, "<p>ok</p>");
    const p = Number(q.get("page") ?? "1");
    const items = Array.from({ length: 5 }, (_, i) => `<li><a href="/t/m-pages/item?n=${(p - 1) * 5 + i + 1}">Item ${(p - 1) * 5 + i + 1}</a></li>`).join("");
    return html(`List ${p}`, `<ul>${items}</ul>${p < 3 ? `<a href="/t/m-pages?page=${p + 1}">Next</a>` : ""}`);
  }
  if (id === "m-links") {
    if (step === "") return html("Shop", '<a href="/t/m-links/shoes">Shoes</a> <a href="/t/m-links/hats">Hats</a>');
    if (step === "shoes") return html("Shoes", '<a href="/t/m-links/runner">Runner</a> <a href="/t/m-links/loafer">Loafer</a>');
    if (step === "runner") return html("Runner", '<button onclick="document.title=\'Added Runner\'">Add to cart</button>');
    return html("Other", "<p>nothing</p>");
  }
  if (id === "m-search") {
    if (step === "results") return html("Results", `<a href="/t/m-search/mug">Blue mug</a> <a href="/t/m-search/pan">Red pan</a> <span>query ${esc(q.get("q") ?? "")}</span>`);
    if (step === "mug") return html("Bought Blue mug", "<p>ok</p>");
    return html("Search", '<form action="/t/m-search/results"><label>Search <input name="q" type="search"></label><button>Go</button></form>');
  }
  return undefined;
}

export const TASKS: EvalTask[] = [
  { id: "f-contact", kind: "form", prompt: "Send a contact message as Ann Lee (ann@example.com) saying Hello there.", expectTitle: "Done f-contact", fill: { "Your name": "Ann Lee", "Email address": "ann@example.com", Message: "Hello there" } },
  { id: "f-signup", kind: "form", prompt: "Register Ann Lee on the Pro plan and accept the terms.", expectTitle: "Done f-signup", fill: { "Full name": "Ann Lee", Email: "ann@example.com", Plan: "Pro", "Accept terms": true } },
  { id: "f-survey", kind: "form", prompt: "Answer the survey: Great, subscribe, comment Nice work.", expectTitle: "Done f-survey", fill: { Great: true, "Subscribe to updates": true, Comments: "Nice work" } },
  { id: "f-long", kind: "form", prompt: "Fill in the address form for Ann Lee, 1 Main St, Springfield IL 62704, phone 5551234, company Acme.", expectTitle: "Done f-long", fill: { "First name": "Ann", "Last name": "Lee", Street: "1 Main St", City: "Springfield", State: "IL", "ZIP code": "62704", Phone: "5551234", Company: "Acme" } },
  { id: "f-banner", kind: "form", prompt: "Subscribe ann@example.com to Support updates (dismiss the cookie banner first).", expectTitle: "Done f-banner", fill: { Email: "ann@example.com", Topic: "Support" } },
  { id: "f-selects", kind: "form", prompt: "Order to Canada, size Large, colour Blue, with gift wrap, delivery 2026-12-24.", expectTitle: "Done f-selects", fill: { Country: "Canada", Size: "Large", Colour: "Blue", "Gift wrap": true, "Delivery date": "2026-12-24" } },
  { id: "m-wizard2", kind: "multipage", prompt: "Complete the two-step wizard with first name Ann and last name Lee.", expectTitle: "Done m-wizard2", steps: [{ "First name": "Ann" }, { "Last name": "Lee" }] },
  { id: "m-wizard3", kind: "multipage", prompt: "Complete the three-step wizard: Ann, Lee, Springfield.", expectTitle: "Done m-wizard3", steps: [{ "First name": "Ann" }, { "Last name": "Lee" }, { City: "Springfield" }] },
  { id: "m-pages", kind: "multipage", prompt: "Open Item 12 in the paginated list.", expectTitle: "Item 12", fill: { item: "Item 12" } },
  { id: "m-links", kind: "multipage", prompt: "Add the Runner shoes to the cart.", expectTitle: "Added Runner" },
  { id: "m-search", kind: "multipage", prompt: "Search for mug and open the Blue mug result.", expectTitle: "Bought Blue mug", fill: { Search: "mug" } },
  { id: "c-seats", kind: "canvas", prompt: "Pick seat B3 on the seat map.", expectTitle: "picked B3", target: "B3" },
  { id: "c-colours", kind: "canvas", prompt: "Pick the blue colour swatch.", expectTitle: "picked sw2", target: "sw2" },
  { id: "c-stars", kind: "canvas", prompt: "Give a rating of four stars.", expectTitle: "picked star4", target: "star4" },
  { id: "c-grid", kind: "canvas", prompt: "Toggle the centre cell of the pixel grid on the canvas.", expectTitle: "picked g11", target: "g11" },
  { id: "c-track", kind: "canvas", prompt: "Click the third segment of the progress track.", expectTitle: "picked seg3", target: "seg3" },
  { id: "s-text", kind: "soup", prompt: "Click Continue on the page.", expectTitle: "soup ok" },
  { id: "s-icons-a", kind: "soup", prompt: "Click the icon that deletes the item (the fourth icon).", expectTitle: "picked p0w4", target: "p0w4" },
  { id: "s-icons-b", kind: "soup", prompt: "Click the icon that opens settings (the second icon).", expectTitle: "picked e4d9", target: "e4d9" },
  { id: "s-cards", kind: "soup", prompt: "Open the middle image card.", expectTitle: "picked card-z4", target: "card-z4" },
];
