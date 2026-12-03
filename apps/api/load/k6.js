// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=ibk_... load/k6.js
// Exercises the API itself: public report reads (the published results page) and starting runs against the mock provider.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const JSON_AUTH = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };

export const options = {
  scenarios: {
    readers: {
      executor: "ramping-vus",
      exec: "read",
      stages: [
        { duration: "10s", target: 50 },
        { duration: "30s", target: 50 },
        { duration: "5s", target: 0 },
      ],
    },
    runs: { executor: "constant-arrival-rate", exec: "startRun", rate: 5, timeUnit: "1s", duration: "40s", preAllocatedVUs: 10 },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
    "http_req_duration{scenario:runs}": ["p(95)<500"],
  },
};

export function setup() {
  const prompts = Array.from({ length: 5 }, (_, i) => ({ input: `Question ${i}: what is ${i} + ${i}?`, reference: String(i * 2) }));
  const set = http.post(`${BASE}/v1/prompt-sets`, JSON.stringify({ name: "k6", prompts }), JSON_AUTH);
  const promptSetId = set.json("id");
  const run = http.post(
    `${BASE}/v1/runs`,
    JSON.stringify({ promptSetId, targets: [{ provider: "mock", model: "mock-fast" }], public: true }),
    JSON_AUTH,
  );
  return { promptSetId, runId: run.json("id") };
}

export function read(data) {
  const res = http.batch([`${BASE}/public/runs`, `${BASE}/public/runs/${data.runId}`]);
  check(res[0], { "list 200": (r) => r.status === 200 });
  check(res[1], { "report 200": (r) => r.status === 200 });
  sleep(0.5); // think time
}

export function startRun(data) {
  const body = JSON.stringify({ promptSetId: data.promptSetId, targets: [{ provider: "mock", model: "mock-fast" }], judge: false });
  check(http.post(`${BASE}/v1/runs`, body, JSON_AUTH), { "run 202": (r) => r.status === 202 });
}
