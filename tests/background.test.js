const { before, beforeEach, test } = require("node:test");
const assert = require("node:assert/strict");

const STORAGE_KEY = "aiPageTranslatorSettings";
const REMOTE_URL = "https://models.example:8443/api";
const TRANSLATE = "AI_PT_LOCAL_LLM_TRANSLATE";
const LIST_MODELS = "AI_PT_LOCAL_LLM_LIST_MODELS";
const ignoreListener = { addListener() {} };
let handleMessage;
let local;
let sync;
let hostGranted;
let permissionChecks;
let requests;
let reply;

before(async () => {
  const ready = new Promise((resolve) => {
    globalThis.chrome = {
      runtime: {
        onInstalled: ignoreListener,
        onStartup: ignoreListener,
        onMessage: { addListener: (listener) => { handleMessage = listener; } }
      },
      commands: { onCommand: ignoreListener },
      contextMenus: {
        removeAll: async () => {},
        create: ({ id }) => { if (id === "ai-pt-options") resolve(); },
        onClicked: ignoreListener
      },
      storage: {
        local: { get: async () => local },
        sync: { get: async () => sync }
      },
      permissions: {
        contains: async (permission) => {
          permissionChecks.push(permission);
          return hostGranted;
        }
      }
    };
  });
  local = {};
  sync = {};
  await import("../src/background.js");
  await ready;
});

beforeEach(() => {
  local = {};
  sync = {};
  hostGranted = true;
  permissionChecks = [];
  requests = [];
  reply = async (url) => Response.json(url.endsWith("/models")
    ? { data: [{ id: "model" }] }
    : { choices: [{ message: { content: "translated" } }] });
});

function stubFetch(t) {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, init });
    return reply(url, init);
  });
}

function send(type, baseUrl) {
  return new Promise((resolve) => {
    assert.equal(handleMessage({
      type,
      baseUrl,
      localLlmRemoteConsentUrl: baseUrl,
      model: "model",
      prompt: "source text",
      targetLanguage: "ko",
      uiLanguage: "en"
    }, { tab: { id: 1 } }, resolve), true);
  });
}

function remoteSettings() {
  return {
    translationEngine: "localLlm",
    localLlmBaseUrl: REMOTE_URL,
    localLlmRemoteConsentUrl: REMOTE_URL
  };
}

test("the worker sends loopback model and translation requests with redirects disabled", async (t) => {
  stubFetch(t);
  assert.deepEqual(await send(LIST_MODELS, "http://localhost:1234"), { ok: true, models: ["model"] });
  assert.deepEqual(await send(TRANSLATE, "http://127.0.0.1:1234/v1"), { ok: true, text: "translated" });
  assert.deepEqual(requests.map(({ url, init }) => [url, init.method, init.redirect]), [
    ["http://localhost:1234/v1/models", "GET", "error"],
    ["http://127.0.0.1:1234/v1/chat/completions", "POST", "error"]
  ]);
  assert.equal(JSON.parse(requests[1].init.body).messages[1].content, "source text");
  assert.deepEqual(permissionChecks, []);
});

test("the worker refuses remote endpoints without locally saved consent for that exact HTTPS URL", async (t) => {
  stubFetch(t);
  sync[STORAGE_KEY] = remoteSettings();
  for (const type of [LIST_MODELS, TRANSLATE]) {
    const response = await send(type, REMOTE_URL);
    assert.equal(response.ok, false);
    assert.match(response.error, /save your consent/);
  }

  local[STORAGE_KEY] = remoteSettings();
  for (const url of [
    "http://models.example:8443/api",
    "https://models.example:9443/api",
    "https://models.example:8443/another-api",
    "https://127.0.0.1.example/v1",
    "http://192.168.1.10/v1"
  ]) {
    assert.equal((await send(TRANSLATE, url)).ok, false, url);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(permissionChecks, []);
});

test("remote model lookup and translation require both saved consent and Chrome host access", async (t) => {
  stubFetch(t);
  local[STORAGE_KEY] = remoteSettings();
  hostGranted = false;
  const denied = await send(TRANSLATE, REMOTE_URL);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /Allow access/);
  assert.deepEqual(requests, []);

  hostGranted = true;
  assert.deepEqual(await send(LIST_MODELS, REMOTE_URL), { ok: true, models: ["model"] });
  assert.deepEqual(await send(TRANSLATE, REMOTE_URL), { ok: true, text: "translated" });
  assert.deepEqual(requests.map(({ url, init }) => [url, init.redirect]), [
    [`${REMOTE_URL}/v1/models`, "error"],
    [`${REMOTE_URL}/v1/chat/completions`, "error"]
  ]);
  assert.deepEqual(permissionChecks, Array(3).fill({ origins: ["https://models.example/*"] }));

  local[STORAGE_KEY].localLlmRemoteConsentUrl = "";
  assert.equal((await send(TRANSLATE, REMOTE_URL)).ok, false);
  assert.equal(requests.length, 2);
});

test("embedded userinfo is rejected before either worker request", async (t) => {
  stubFetch(t);
  local[STORAGE_KEY] = remoteSettings();
  for (const type of [LIST_MODELS, TRANSLATE]) {
    for (const url of [
      "http://user:pass@localhost:1234/v1",
      "http://@127.0.0.1/v1",
      "https://user@models.example:8443/api",
      "https://:@models.example:8443/api",
      "https:///\t@models.example:8443/api"
    ]) {
      const response = await send(type, url);
      assert.equal(response.ok, false, url);
      assert.match(response.error, /without a username or password/);
    }
  }
  assert.deepEqual(requests, []);
});
