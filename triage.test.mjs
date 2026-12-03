import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { server } from "./server.mjs";

let apiUrl;
const manualReview = { status: "manual_review", topic: null, draft: null };

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  apiUrl = `http://127.0.0.1:${server.address().port}/api/triage`;
});

after(async () => {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  await closed;
});

function send(body) {
  return fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

test("API returns ready with an allowed topic and a draft", async () => {
  const reply = await send(JSON.stringify({ text: "Когда будет доставка?" }));
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), {
    status: "ready",
    topic: "delivery",
    draft: "Спасибо за обращение. Уточним детали заявки.",
  });
});

for (const body of ["", "{", "null", "{}", '{"text":123}', '{"text":"  "}']) {
  test(`API rejects invalid input ${JSON.stringify(body)}`, async () => {
    const reply = await send(body);
    assert.equal(reply.status, 400);
    assert.deepEqual(await reply.json(), { status: "invalid_input" });
  });
}

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
  test(`API returns manual review for ${marker}`, async () => {
    const started = performance.now();
    const reply = await send(JSON.stringify({ text: marker }));
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), manualReview);
    if (marker === "[timeout]") {
      assert.ok(performance.now() - started < 1_000, "must respond before the mock's 1,200 ms delay");
    }
  });
}

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const pageScript = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];

function openPage() {
  let submit;
  const pending = [];
  const elements = {
    form: { addEventListener: (_, listener) => { submit = listener; } },
    "#message": { value: "", focus() {} },
    "#status": { textContent: "" },
    "#draft": { textContent: "", hidden: true },
  };
  runInNewContext(pageScript, {
    document: { querySelector: (selector) => elements[selector] },
    fetch: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });
  return {
    status: elements["#status"],
    draft: elements["#draft"],
    submit(text) {
      elements["#message"].value = text;
      return submit({ preventDefault() {} });
    },
    reply(index, body) {
      pending[index].resolve(new Response(JSON.stringify(body)));
    },
    fail(index) {
      pending[index].reject(new Error("Network unavailable"));
    },
  };
}

const ready = { status: "ready", topic: "delivery", draft: "Уточним сроки доставки." };

for (const scenario of ["manual_review", "network error"]) {
  test(`page clears the previous draft after ${scenario}`, async () => {
    const page = openPage();
    const success = page.submit("Доставка");
    page.reply(0, ready);
    await success;
    assert.equal(page.draft.textContent, ready.draft);
    assert.equal(page.draft.hidden, false);

    const failure = page.submit("Другая заявка");
    assert.equal(page.draft.textContent, "");
    if (scenario === "manual_review") page.reply(1, manualReview);
    else page.fail(1);
    await failure;
    assert.match(page.status.textContent, /ручной разбор/);
    assert.equal(page.draft.textContent, "");
    assert.equal(page.draft.hidden, true);
  });
}

test("page keeps the second result when the first reply arrives last", async () => {
  const page = openPage();
  const first = page.submit("Доставка");
  const second = page.submit("Стоимость");
  page.reply(1, { status: "ready", topic: "pricing", draft: "Уточним стоимость." });
  await second;
  page.reply(0, ready);
  await first;
  assert.match(page.status.textContent, /Стоимость/);
  assert.equal(page.draft.textContent, "Уточним стоимость.");
});

test("blank submission shows a prompt and invalidates a pending reply", async () => {
  const page = openPage();
  const first = page.submit("Доставка");
  await page.submit("   ");
  page.reply(0, ready);
  await first;
  assert.equal(page.status.textContent, "Введите текст заявки.");
  assert.equal(page.draft.hidden, true);
});
