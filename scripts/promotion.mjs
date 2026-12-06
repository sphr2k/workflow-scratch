import { readFile } from "node:fs/promises";

const env = process.env;
const policy = JSON.parse(await readFile(".github/workflow-policy.json", "utf8"));
const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"));
const [target] = policy.promotion.targets;
const release = event.release?.tag_name ?? event.inputs?.release ?? target.stages.at(-1).release;
const stage = target.stages.find((entry) => entry.release === release);
if (!stage) throw new Error("Unregistered synthetic target release");

const repo = env.GITHUB_REPOSITORY;
const repositoryId = event.repository.id;
const url = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
const headers = {
  accept: "application/vnd.github+json",
  authorization: `Bearer ${env.GH_TOKEN}`,
  "content-type": "application/json",
};
const github = async (path, body) => {
  const response = await fetch(`${env.GITHUB_API_URL}/repos/${repo}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`GitHub fixture operation failed: HTTP ${response.status}`);
  return response.json();
};
const makeDeployment = (environment, payload) =>
  github("deployments", {
    ref: stage.source, environment, auto_merge: false, required_contexts: [],
    payload, production_environment: false, transient_environment: false,
  });
const markDeployed = (deployment) =>
  github(`deployments/${deployment.id}/statuses`, {state:"success",auto_inactive:false,log_url:url});
const tuple = {release, source:stage.source, digest:stage.digest};
const candidate = {kind:"promotion",...tuple,target:target.target,environment:target.environment};
const identity = (proof, deployment) => JSON.stringify([
  "workflow",1,"promotion",repositoryId,release,stage.source,stage.digest,
  proof.target,proof.environment,deployment.id,
]);

if (event.inputs?.mode === "record-predecessor") {
  if (stage !== target.stages[0]) throw new Error("Fixture records live predecessor proof only for the first stage");
  const proof = stage.proof;
  const deployed = await github(`deployments?environment=${target.environment}&sha=${stage.source}`);
  if (!deployed.length || !(await github(`deployments/${deployed[0].id}/statuses`)).some((status) => status.state === "success"))
    throw new Error("Synthetic predecessor has not been deployed");
  const acceptance = await makeDeployment(proof.environment, {version:1,...tuple,target:proof.target,environment:proof.environment});
  await markDeployed(acceptance);
  const check = await github("check-runs", {
    name:proof.check,head_sha:stage.source,status:"completed",conclusion:"success",
    external_id:identity(proof, acceptance),details_url:url,
  });
  console.log("Published synthetic live evidence", acceptance.id, check.id);
  process.exit(0);
}

const {object:{sha:policyRevision}} = await github(`git/ref/heads/${event.repository.default_branch}`);
const endpoint = new URL(env.WORKFLOW_CI_URL);
if (endpoint.protocol !== "https:" || endpoint.pathname !== "/mcp/ci" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
  throw new Error("Unexpected gate endpoint");
const authors = {"release":"release","workflow_dispatch":"manual","schedule":"schedule"};
if (!(env.GITHUB_EVENT_NAME in authors)) throw new Error("Event cannot reach the scratch writer");
const ask = async () => {
  const response = await fetch(endpoint, {
    method:"POST",redirect:"manual",signal:AbortSignal.timeout(20000),
    headers:{
      accept:"application/json, text/event-stream","content-type":"application/json",
      "cf-access-client-id":env.CF_ACCESS_CLIENT_ID,"cf-access-client-secret":env.CF_ACCESS_CLIENT_SECRET,
    },
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"workflow_gate",arguments:{
      version:1,repositoryId,policyRevision,candidate,
    }}}),
  });
  if (!response.ok) throw new Error(`Gate transport rejected: HTTP ${response.status}`);
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
  const proof = data && JSON.parse(data).result?.structuredContent;
  if (proof?.ok !== true) throw new Error(`Coordinator rejected candidate: ${proof?.code ?? "invalid_proof"}`);
  if (proof.repositoryId !== repositoryId || proof.policyRevision !== policyRevision || proof.expiresAt <= Date.now() ||
      Object.entries(candidate).some(([key,value]) => proof.candidate?.[key] !== value) || proof.predecessor === undefined)
    throw new Error("Gate did not admit the exact fixture candidate");
  return proof;
};
const first = await ask();
const deployments = await github(`deployments?environment=${target.environment}`);
const last = deployments[0];
if (last !== undefined) {
  const status = (await github(`deployments/${last.id}/statuses`))[0];
  if (status?.state !== "success") throw new Error("Scratch target has an incomplete write");
  const previous = typeof last.payload === "string" ? JSON.parse(last.payload) : last.payload;
  if (Object.entries(tuple).every(([key,value]) => previous?.[key] === value)) {
    console.log("Scratch target already contains exact approved release", release);
    process.exit(0);
  }
  if (!first.predecessor || Object.entries(first.predecessor).some(([key,value]) => previous?.[key] !== value))
    throw new Error("Scratch target predecessor does not match the approval");
} else if (first.predecessor !== null) {
  throw new Error("Scratch target is missing required predecessor");
}
const final = await ask();
if (JSON.stringify(final.predecessor) !== JSON.stringify(first.predecessor)) throw new Error("Gate predecessor changed");
const deployment = await makeDeployment(target.environment, {version:1,...tuple,target:target.target,environment:target.environment});
await markDeployed(deployment);
console.log("Synthetic target advanced", release, deployment.id);
