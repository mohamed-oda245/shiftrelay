// End-to-end check of the peer call on the live site: another origin asks ShiftRelay for a
// brief and the caller must render all four groups. Catches the two failures that reached
// production by hand: a network whose brief agent stopped declaring its action, and a
// caller that could not read the shape the brief actually ships.
//
//   node scripts/check-peer-call.mjs [caller-url] [board]
//
// Exit code 0 means the caller rendered four groups with items. Any other outcome prints
// what it saw and exits 1, so it can gate a deploy.

import { chromium } from "playwright";

const callerUrl = process.argv[2] || "https://mohamed-oda245.github.io/shiftrelay/caller/";
const board = process.argv[3] || "jira-snapshot";
const questions = {
  "jira-snapshot": "What needs action now on the Jira snapshot?",
  "clinic-ops": "Which items need action now on the clinic-ops board?",
  "release-4-2": "What needs action now on release-4-2?"
};
const question = questions[board] || `What needs action now on the ${board} board?`;

const browser = await chromium.launch();
const page = await browser.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error && error.message ? error.message : error)));

const fail = async (message) => {
  const brief = await page.locator("#brief").innerText().catch(() => "");
  const status = await page.locator("#status").innerText().catch(() => "");
  console.error(`FAIL ${message}`);
  if (status) console.error(`  status: ${status.trim().slice(0, 300)}`);
  if (brief) console.error(`  brief: ${brief.trim().slice(0, 300)}`);
  if (pageErrors.length) console.error(`  page errors: ${pageErrors.join(" | ").slice(0, 300)}`);
  await browser.close();
  process.exit(1);
};

try {
  await page.goto(`${callerUrl}?cb=${Date.now()}`, { waitUntil: "load", timeout: 45000 });
  await page.selectOption("#board", board);
  await page.fill("#question", question);
  await page.click("#review");
  await page.waitForSelector("#allow", { state: "visible", timeout: 20000 });
  await page.click("#allow");

  const rendered = await page
    .waitForFunction(
      () => {
        const host = document.querySelector("#brief");
        if (!host) return null;
        const text = host.innerText || "";
        if (text.includes("no four-group brief")) return { failed: true, text };
        const headings = [...host.querySelectorAll("h2, summary")].map((node) => node.textContent.trim());
        if (headings.length < 4) return null;
        return { failed: false, headings, text };
      },
      { timeout: 90000 }
    )
    .then((handle) => handle.jsonValue())
    .catch(() => null);

  if (!rendered) await fail("the caller never rendered a brief");
  if (rendered.failed) await fail("the caller refused the reply shape");

  const trace = (await page.locator("#trace").innerText()).split("\n").map((line) => line.trim()).filter(Boolean);
  const bridge = trace.find((line) => line.startsWith("action website_get_shift_brief"));
  const validated = trace.find((line) => line.startsWith("validated:"));
  const firstItem = rendered.text.split("\n").map((line) => line.trim()).filter(Boolean).find((line) => /^[A-Z][A-Z0-9]+-\d+ ·/.test(line));

  if (!bridge) await fail("no bridge line in the trace, so the brief action was never sent");
  if (!validated || !/brief action (declared by the brief agent|inherited from actions\.agentTools)/.test(validated)) await fail("the network validated without a brief action the agent can reach");
  if (!firstItem) await fail("four groups rendered but no item appeared in the first group");

  console.log(`PASS ${callerUrl} board=${board}`);
  console.log(`  ${validated}`);
  console.log(`  ${bridge}`);
  console.log(`  groups: ${rendered.headings.join(" | ")}`);
  console.log(`  first item: ${firstItem}`);
  await browser.close();
  process.exit(0);
} catch (error) {
  await fail(`threw: ${error && error.message ? error.message : error}`);
}
