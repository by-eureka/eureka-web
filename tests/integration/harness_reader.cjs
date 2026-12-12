// Read the same completed run through the extension's compiled trace and artifact readers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Both readers may shorten displayed text. Each must retain the original batch's verdicts.
async function checkProbes(reader, webEvents) {
  const isProbe = e => e.event === 'tool' && e.data.name === 'lean_check' && !e.data.error;
  const local = reader.events.filter(isProbe), web = webEvents.filter(isProbe);
  assert.ok(local.length, 'expected a completed Lean batch');
  assert.equal(local.length, web.length);
  for (const [index, event] of local.entries()) {
    const stored = web[index];
    assert.equal(stored.attempt, event.attempt);
    assert.equal(stored.data.call_id, event.data.call_id);
    assert.equal(stored.turn, event.turn ?? null);
    const raw = await reader.rawEvent(event.seq);
    const rows = JSON.parse(raw.output);
    const verdicts = rows.map(row => typeof row.success === 'boolean' ? row.success : null);
    const counts = [verdicts.length, verdicts.filter(v => v === true).length,
      verdicts.filter(v => v === false).length, verdicts.filter(v => v === null).length];
    for (const summary of [event.data.summary, stored.data.summary]) {
      assert.deepEqual([summary.total, summary.succeeded, summary.failed, summary.unreported], counts);
      assert.deepEqual(summary.commands.map(row => row.success), verdicts);
      assert.deepEqual(summary.commands.map(row => row.truncated), rows.map(row => row.truncated === true));
    }
  }
}

async function main() {
  const [extension, run, id, verdict] = process.argv.slice(2);
  const { TraceReader, streamPreview, reasoningText } = require(path.join(extension, 'dist/src/trace'));
  const { readArtifact } = require(path.join(extension, 'dist/src/paths'));
  const { candidateReceipt, checkCandidateReceipt } = require(path.join(extension, 'dist/src/candidate'));
  const { paths, result: web, usage, turns, preview, probes, patchEvents } = JSON.parse(fs.readFileSync(0, 'utf8'));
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
  await checkProbes(reader, probes);
  if (patchEvents) {
    const edits = reader.events.filter(e => e.attempt === id && e.data.name === 'apply_patch');
    assert.deepEqual(edits.map(e => e.event), ['tool_start', 'tool']);
    for (const [index, event] of edits.entries()) {
      assert.equal(event.data.call_id, patchEvents[index].data.call_id);
      assert.equal(event.turn ?? null, patchEvents[index].turn);
      assert.deepEqual({ ...event.data.summary }, patchEvents[index].data.summary);
    }
  }
  const agent = reader.agents.get(id);
  assert.ok(agent, id);
  assert.equal(agent.status, verdict);
  assert.deepEqual(reader.usage, usage);
  assert.deepEqual(agent.usage, usage);
  assert.equal(agent.turns, turns);
  if (preview) {
    const stem = path.basename(agent.request, '.json').replace(/^request-/, '');
    const stream = await streamPreview(path.join(path.dirname(agent.request), 'stream-' + stem + '.jsonl'));
    const response = JSON.parse(fs.readFileSync(path.join(path.dirname(agent.request), 'response-' + stem + '.json'), 'utf8'));
    assert.equal(stream.bytes, preview.stream_bytes);
    assert.equal(stream.text, preview.thinking);
    assert.equal(reasoningText(response), preview.thinking);
  }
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

module.exports = { checkProbes };

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
