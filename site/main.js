const NAMES = { s: "src", d: "docs", o: "orders" };
const $ = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];

const within = (a, b) => [...a].every((p) => b.includes(p));
const list = (set) => {
  const names = [...set].map((p) => NAMES[p]);
  return names.length < 2 ? (names[0] ?? "nothing") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};
const fill = (disc, set) => {
  for (const p of "sdo") disc.classList.toggle(`has-${p}`, set.includes(p));
};

let parent = "sdo";

function showLattice() {
  for (const node of all(".node")) {
    node.setAttribute("aria-pressed", String(node.dataset.set === parent));
    node.classList.toggle("off", !within(node.dataset.set, parent));
  }
  for (const line of all(".lattice line")) line.classList.toggle("off", !within(line.dataset.e.split("-")[0], parent));

  const missing = [..."sdo"].filter((p) => !parent.includes(p)).join("");
  $(".who").textContent = parent === "sdo" ? "Your session holds the most" : `This agent holds ${list(parent)}`;
  $(".can").textContent =
    parent === "sdo"
      ? "Its subagents can hold any set joined below it. No line leads up."
      : parent
        ? `Its subagents can hold the same or less. It can never give them ${list(missing).replace(" and ", " or ")}.`
        : "Its subagents hold nothing either.";
}

function showRule() {
  const type = $('[name="type"]:checked').value;
  const ask = all('[name="ask"]:checked')
    .map((box) => box.value)
    .join("");
  const refused = !within(ask, parent);
  const got = refused ? "" : [..."sdo"].filter((p) => ask.includes(p) && type.includes(p)).join("");

  fill($("#parent-disc"), parent);
  fill($("#type-disc"), type);
  fill($("#ask-disc"), ask);
  fill($("#result-disc"), got);
  $("#parent-text").textContent = list(parent);
  $("#result-text").textContent = refused ? "The request is refused" : `The subagent gets ${list(got)}`;

  const cut = [...ask].filter((p) => !type.includes(p)).join("");
  $("#result-why").textContent = refused
    ? "“You cannot give a subagent more than you have.”"
    : !ask
      ? "It asked for nothing."
      : cut
        ? `The request asked for ${list(cut)}${got ? " too" : ""}, but the policy for this type leaves ${cut.length > 1 ? "them" : "it"} out.`
        : "All three allow everything it asked for.";
}

for (const node of all(".node"))
  node.addEventListener("click", () => {
    parent = node.dataset.set;
    showLattice();
    showRule();
  });
for (const input of all(".meet input")) input.addEventListener("change", showRule);

for (const button of all(".copy"))
  button.addEventListener("click", async () => {
    const code = button.parentElement.querySelector("code");
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(code);
      button.textContent = "Selected";
    }
    setTimeout(() => {
      button.textContent = "Copy";
    }, 2000);
  });

// Browsers can restore form choices after a reload.
showLattice();
showRule();
