// Shared by both pages: site-wide navigation bar (tool switcher, Beta label, feedback link).
// FEEDBACK_URL: paste the Google Form's share link here. While it is empty, the Feedback link is hidden.
(function () {
  var FEEDBACK_URL = "";
  // GOATCOUNTER_CODE: the name chosen at goatcounter.com signup (the "x" in x.goatcounter.com). Empty = no counting.
  var GOATCOUNTER_CODE = "stovestovec";
  var page = document.body.dataset.page; // "cards" or "analyzer"
  var root = page === "analyzer" ? "../" : "./";
  var css = document.createElement("style");
  css.textContent =
    ".sitenav{display:flex;align-items:center;gap:6px 14px;flex-wrap:wrap;padding:8px 16px;background:#0f1114;border-bottom:1px solid #2b2f38;font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}" +
    ".sitenav .brand{font-weight:700;color:#e8e9ec;text-decoration:none;white-space:nowrap;display:flex;align-items:center;gap:8px}" +
    ".sitenav .beta{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#f3d9a4;border:1px solid #6b5124;background:#2b2417;border-radius:999px;padding:1px 7px}" +
    ".sitenav .tools{display:flex;background:#1b1e24;border:1px solid #2b2f38;border-radius:10px;padding:3px;gap:3px}" +
    ".sitenav .tools a{color:#9aa0ab;text-decoration:none;padding:5px 14px;border-radius:7px;font-weight:600;white-space:nowrap}" +
    ".sitenav .tools a:hover{color:#e8e9ec;background:#262a32}" +
    ".sitenav .tools a[aria-current=page]{background:#5b8def;color:#fff}" +
    ".sitenav .sp{flex:1}" +
    ".sitenav .fb{color:#9aa0ab;text-decoration:none;white-space:nowrap}.sitenav .fb:hover{color:#e8e9ec;text-decoration:underline}" +
    "@media (max-width:640px){.sitenav{padding:8px 12px}.sitenav .tools{order:3;width:100%}.sitenav .tools a{flex:1;text-align:center}}";
  document.head.appendChild(css);
  var nav = document.createElement("nav");
  nav.className = "sitenav";
  nav.setAttribute("aria-label", "Site");
  nav.innerHTML =
    '<a class="brand" href="' + root + '">Limited Insights <span class="beta" title="A free fan project, made for fun and still in development. Numbers can be wrong or change.">Beta</span></a>' +
    '<div class="tools">' +
    '<a href="' + root + '"' + (page === "cards" ? ' aria-current="page"' : "") + ">Flash cards</a>" +
    '<a href="' + root + 'analyzer/"' + (page === "analyzer" ? ' aria-current="page"' : "") + ">Set analyzer</a>" +
    "</div><span class=\"sp\"></span>" +
    (FEEDBACK_URL ? '<a class="fb" href="' + FEEDBACK_URL + '" target="_blank" rel="noopener">Send feedback</a>' : "");
  document.body.insertBefore(nav, document.body.firstChild);
  // Cookie-free visit counting (GoatCounter). window.siteEvent("name") records an event; it does nothing while counting is off.
  var queue = [];
  window.siteEvent = function (name) {
    if (!GOATCOUNTER_CODE) return;
    if (window.goatcounter && window.goatcounter.count) window.goatcounter.count({ path: name, title: name, event: true });
    else queue.push(name);
  };
  if (GOATCOUNTER_CODE) {
    var gc = document.createElement("script");
    gc.async = true; gc.src = "https://gc.zgo.at/count.js";
    gc.dataset.goatcounter = "https://" + GOATCOUNTER_CODE + ".goatcounter.com/count";
    gc.onload = function () { var q = queue; queue = []; q.forEach(window.siteEvent); };
    document.head.appendChild(gc);
    document.addEventListener("DOMContentLoaded", function () {
      document.querySelectorAll("[data-analytics]").forEach(function (el) { el.hidden = false; });
    });
  }
  if (FEEDBACK_URL) document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll("[data-feedback]").forEach(function (el) { el.hidden = false; el.querySelector("a").href = FEEDBACK_URL; });
  });
})();
