import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  ColabRuntimeManager,
  normalizeRemotePath,
  resolveHardwareSpec,
  buildPythonWrapper,
  stripXssi,
  truncateTail,
} = require("../src/providers/colab_manager.js");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}: ${err && err.stack ? err.stack : err}`);
  }
}

await test("normalizeRemotePath: normalizes relative, leading-slash, and Windows paths under /content", () => {
  assert.equal(normalizeRemotePath("hero.png"), "content/hero.png");
  assert.equal(normalizeRemotePath("/content/out/model.glb"), "content/out/model.glb");
  assert.equal(normalizeRemotePath("sub\\data.csv"), "content/sub/data.csv");
  assert.equal(normalizeRemotePath("/tmp/cache.bin"), "tmp/cache.bin");
  assert.equal(normalizeRemotePath(""), "content");
});

await test("resolveHardwareSpec: maps GPU/TPU/High-RAM accurately and guards unsupported shapes", () => {
  assert.deepEqual(resolveHardwareSpec({ gpu: "t4", high_mem: true }), {
    variant: "GPU",
    accelerator: "T4",
    shape: "hm",
    label: "T4",
    high_mem: true,
  });
  // L4 only has single shape -> shape must be null even if high_mem requested
  assert.deepEqual(resolveHardwareSpec({ gpu: "L4", high_mem: true }), {
    variant: "GPU",
    accelerator: "L4",
    shape: null,
    label: "L4",
    high_mem: false,
  });
  assert.deepEqual(resolveHardwareSpec({ tpu: "v5e1" }), {
    variant: "TPU",
    accelerator: "V5E1",
    shape: null,
    label: "V5E1",
    high_mem: false,
  });
  assert.throws(() => resolveHardwareSpec({ gpu: "RTX9090" }), /Unsupported GPU/);
});

await test("stripXssi & truncateTail & buildPythonWrapper", () => {
  assert.equal(stripXssi(")]}'\n{\"ok\":true}"), '{"ok":true}');
  const t = truncateTail("0123456789", 4);
  assert.equal(t.truncated, true);
  assert.ok(t.text.endsWith("6789"));
  const py = buildPythonWrapper({ code: "print('hi')", scriptArgs: ["--epochs", "5"] });
  assert.ok(py.includes('sys.argv = ["script.py","--epochs","5"]'));
  assert.ok(py.includes("print('hi')"));
});

await test("ColabRuntimeManager.runJob: full lifecycle (assign -> upload file+dir -> exec WS + save figure -> download binary -> auto-unassign)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-colab-test-"));
  try {
    const inDir = path.join(tmpRoot, "inputs");
    const outDir = path.join(tmpRoot, "outputs");
    fs.mkdirSync(inDir, { recursive: true });
    const inFile = path.join(inDir, "sample.txt");
    fs.writeFileSync(inFile, "hello colab input", "utf-8");
    const scriptFile = path.join(tmpRoot, "job.py");
    fs.writeFileSync(scriptFile, "print('GPU_READY')\n", "utf-8");

    const remoteFs = new Map(); // relPath -> { type, format, content }
    const calls = [];
    let unassignedEndpoint = null;

    const fakeFetch = async (url, init = {}) => {
      const u = new URL(url);
      const method = (init.method || "GET").toUpperCase();
      calls.push(`${method} ${u.pathname}`);
      const jsonResp = (obj, xssi = false, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        statusText: "OK",
        text: async () => (xssi ? ")]}'\n" : "") + (obj === null ? "" : JSON.stringify(obj)),
      });

      if (u.pathname === "/tun/m/assignments") return jsonResp({ assignments: [] }, true);
      if (u.pathname === "/tun/m/assign" && method === "GET") {
        assert.equal(u.searchParams.get("variant"), "GPU");
        assert.equal(u.searchParams.get("accelerator"), "T4");
        return jsonResp({ token: "xsrf-assign-123" }, true);
      }
      if (u.pathname === "/tun/m/assign" && method === "POST") {
        assert.equal(init.headers["X-Goog-Colab-Token"], "xsrf-assign-123");
        return jsonResp(
          {
            endpoint: "m-s-test-ep1",
            accelerator: "T4",
            variant: 1,
            runtimeProxyInfo: {
              url: "https://8080-m-s-test-ep1.prod.r.colab.dev",
              token: "proxy-jwt-xyz",
              tokenExpiresInSeconds: 3600,
            },
          },
          true
        );
      }
      if (u.pathname === "/tun/m/unassign/m-s-test-ep1" && method === "GET") {
        return jsonResp({ token: "xsrf-unassign-999" }, true);
      }
      if (u.pathname === "/tun/m/unassign/m-s-test-ep1" && method === "POST") {
        assert.equal(init.headers["X-Goog-Colab-Token"], "xsrf-unassign-999");
        unassignedEndpoint = "m-s-test-ep1";
        return jsonResp(null, false, 200);
      }
      if (u.pathname === "/api/kernels" && method === "GET") return jsonResp([]);
      if (u.pathname === "/api/kernels" && method === "POST") return jsonResp({ id: "kernel-abc" });
      if (u.pathname.startsWith("/api/contents/")) {
        const rel = decodeURIComponent(u.pathname.slice("/api/contents/".length));
        if (method === "PUT") {
          const body = JSON.parse(init.body);
          remoteFs.set(rel, body);
          return jsonResp({ path: rel, type: body.type });
        }
        if (method === "GET") {
          if (rel === "content/out") {
            return jsonResp({
              type: "directory",
              path: "content/out",
              content: [{ name: "mesh.glb", path: "content/out/mesh.glb", type: "file" }],
            });
          }
          if (rel === "content/out/mesh.glb") {
            return jsonResp({
              type: "file",
              path: rel,
              format: "base64",
              content: Buffer.from("glTF-BINARY-TEST").toString("base64"),
            });
          }
          const entry = remoteFs.get(rel);
          if (!entry) return jsonResp({ error: "not found" }, false, 404);
          return jsonResp(entry);
        }
      }
      throw new Error(`Unexpected fakeFetch call: ${method} ${url}`);
    };

    // Fake WebSocket simulating Jupyter execute_request -> stream + display_data(png) + execute_reply + idle
    const fakeWsFactory = () => {
      const listeners = new Map();
      const emit = (ev, data) => {
        for (const fn of listeners.get(ev) || []) fn(data);
      };
      const ws = {
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        send(raw) {
          const req = JSON.parse(raw);
          const pid = req.header.msg_id;
          queueMicrotask(() => {
            emit("message", { data: JSON.stringify({ header: { msg_type: "stream" }, parent_header: { msg_id: pid }, content: { name: "stdout", text: "GPU_READY\nTesla T4\n" } }) });
            emit("message", {
              data: JSON.stringify({
                header: { msg_type: "display_data" },
                parent_header: { msg_id: pid },
                content: { data: { "image/png": Buffer.from("PNGDATA").toString("base64") } },
              }),
            });
            emit("message", { data: JSON.stringify({ header: { msg_type: "execute_reply" }, parent_header: { msg_id: pid }, content: { status: "ok" } }) });
            emit("message", { data: JSON.stringify({ header: { msg_type: "status" }, parent_header: { msg_id: pid }, content: { execution_state: "idle" } }) });
          });
        },
        close() {},
      };
      queueMicrotask(() => emit("open", {}));
      return ws;
    };

    const mgr = new ColabRuntimeManager("persist:gemini", outDir, {
      accountName: "main",
      fetchFn: fakeFetch,
      wsFactory: fakeWsFactory,
    });

    const res = await mgr.runJob({
      gpu: "t4",
      script_path: scriptFile,
      uploads: [inFile],
      downloads: ["/content/out"],
      out_dir: outDir,
    });

    assert.equal(res.ok, true);
    assert.equal(res.runtime_deleted, true);
    assert.equal(unassignedEndpoint, "m-s-test-ep1");
    assert.equal(res.uploaded.length, 1);
    assert.equal(res.uploaded[0].remote_path, "/content/sample.txt");
    assert.equal(res.downloaded.length, 1);
    assert.equal(fs.readFileSync(res.downloaded[0].local_path, "utf-8"), "glTF-BINARY-TEST");
    assert.equal(res.execution.saved_images.length, 1);
    assert.ok(fs.existsSync(res.execution.saved_images[0]));
    assert.ok(fs.existsSync(res.execution.log_file));
    assert.match(res.execution.stdout, /GPU_READY/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

console.log(`\nColab unit suite finished: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
