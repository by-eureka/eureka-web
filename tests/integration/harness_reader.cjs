// Read the same completed run through the extension's compiled trace and artifact readers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const [extension, run, id, verdict] = process.argv.slice(2);
  const { TraceReader } = require(path.join(extension, 'dist/src/trace'));
  const { readArtifact } = require(path.join(extension, 'dist/src/paths'));
  const { candidateReceipt, checkCandidateReceipt } = require(path.join(extension, 'dist/src/candidate'));
  const { paths, result: web, usage, turns } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const trace = path.join(run, 'trace.jsonl');
  const size = fs.statSync(trace).size;
  const reader = new TraceReader(trace);
  while (reader.offset < size) {
    const offset = reader.offset;
    await reader.read();
    assert.ifError(reader.error);
    assert.ok(reader.offset > offset, 'trace ended with an incomplete record');
  }
  assert.equal(reader.malformed, 0);
  const agent = reader.agents.get(id);
  assert.ok(agent, id);
  assert.equal(agent.status, verdict);
  assert.deepEqual(reader.usage, usage);
  assert.deepEqual(agent.usage, usage);
  assert.equal(agent.turns, turns);
  const sources = await Promise.all(paths.map(async file => {
    const artifact = paths.length === 1 ? agent.candidate : path.join(agent.candidate, file);
    return { file, text: await readArtifact(run, artifact) };
  }));
  assert.deepEqual(web.files, sources.map(({ file, text }) => ({ path: file, content: text })));
  const receipt = candidateReceipt(agent.status, sources);
  assert.equal(checkCandidateReceipt(receipt, sources), web.status === 'verified');
  if (sources.length > 1) {
    assert.throws(() => checkCandidateReceipt(receipt, sources.slice(0, 1)), /changed after capture/i);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
