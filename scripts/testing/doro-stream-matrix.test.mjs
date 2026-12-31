import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";

let matrix;
beforeAll(() => {
  const input = process.env.DORO_STREAM_MATRIX_FILE;
  const temp = input ? undefined : mkdtempSync(join(tmpdir(), "matrix-check-"));
  const file = input || join(temp, "streams.json");
  try {
    if (!input) execFileSync(process.execPath, [join(import.meta.dirname, "doro-stream-matrix.mjs"),
      "--per-kind", "25", "--seed", "105", "--out", file], { stdio: ["ignore", "ignore", "inherit"] });
    matrix = JSON.parse(readFileSync(file, "utf8"));
    console.info("Stream matrix", input ?? "fresh fixture", matrix.summary);
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}, 180_000);

const kinds = ["direct", "handoff", "room", "routine"];
const rows = kind => matrix.rounds.filter(row => row.kind === kind);
const unique = items => new Set(items).size;

it("covers 25 four-way switches with distinct turns and generation bindings", () => {
  expect(matrix).toMatchObject({ seed: 105, perKind: 25, summary: { total: 100, switches: 25 } });
  expect(matrix.rounds).toHaveLength(100);
  expect(matrix.changes).toHaveLength(25);
  for (const kind of kinds) expect(rows(kind)).toHaveLength(25);
  for (const key of ["threadId", "executionId", "generation"]) {
    expect(unique(matrix.rounds.map(r => r.execution[key]))).toBe(100);
  }
  for (let i = 1; i <= 25; i++) {
    expect(matrix.rounds.filter(r => r.wave === i).map(r => r.kind).sort()).toEqual(kinds);
  }
});

it("keeps the same host, overlaps two real workers, and drains each retired revision", () => {
  expect(unique(matrix.changes.map(c => c.pid))).toBe(1);
  for (const [i, change] of matrix.changes.entries()) {
    const { pid, from, to, workers, remainingPid, remainingRefs } = change;
    expect(pid).toBeGreaterThan(0);
    expect(change.wave).toBe(i + 1);
    expect(from).toBe(i ? matrix.changes[i - 1].to : "1.0.0");
    expect(to).toBe(from === "1.0.0" ? "1.0.1" : "1.0.0");
    expect(workers).toHaveLength(2);
    expect(unique([pid, ...workers.map(w => w.pid)])).toBe(3);
    expect(workers.every(w => w.pid > 0 && w.refs > 0)).toBe(true);
    expect(remainingPid).toBe(workers[1].pid);
    expect(remainingRefs).toBe(2);
    if (i) expect(workers[0].pid).toBe(matrix.changes[i - 1].remainingPid);
  }
});

it("delivers the first segment before selection and every subsequent segment on the original execution", () => {
  for (const row of matrix.rounds) {
    const { threadId, wave, instanceId, first, task, execution, revision, turnId, terminal } = row;
    const change = matrix.changes[wave - 1];
    expect(threadId).toBe(row.kind + "-" + wave);
    expect(revision).toBe(change.from);
    expect(row.requests).toEqual([revision]);
    expect(row.afterSwitch).toBe(instanceId === "solo" ? revision : change.to);
    for (const id of [turnId, task.generation, execution.executionId]) expect(id).toMatch(/\S/);
    expect(task.threadId).toBe(threadId);
    expect(execution).toEqual({ ...task, instanceId, revision, executionId: first.executionId });
    expect(row.owner).toEqual(execution);
    expect(row.misrouted).toBe(0);
    expect(terminal.turnId).toBe(turnId);
    expect(first.at).toBeLessThan(change.requestedAt);
    expect(change.requestedAt).toBeLessThan(change.switchedAt);
    expect(change.switchedAt).toBeLessThan(row.continuedAt);
    expect(row.continuedAt).toBeLessThan(terminal.at);
    expect(first.text).toBe("first/" + threadId);
    expect(row.chunks).toBeGreaterThanOrEqual(16);
    expect(row.text).toBe(first.text + Array.from({ length: row.chunks }, (_, i) => "/" + threadId + "-" + i).join(""));
    expect(row.savedText).toBe(row.text);
  }
});

it("admits work on the shared instance while only the exclusive holder waits to change", () => {
  expect(matrix.exclusive).toHaveLength(24);
  for (const [i, sample] of matrix.exclusive.entries()) {
    const change = matrix.changes[i];
    const holder = rows("direct").find(r => r.wave === i + 1);
    const peer = rows("room").find(r => r.wave === i + 2);
    expect(sample).toMatchObject({ wave: i + 1, busy: true, idle: true, peerStillRunning: true, revision: change.to,
      holder: holder.threadId, generation: holder.owner.generation, peer: peer.threadId, peerExecutionId: peer.owner.executionId });
    expect(holder.instanceId).toBe("solo");
    expect(holder.resource).toBe("device");
    expect(peer.instanceId).toBe("shared");
    expect(peer.revision).toBe(change.to);
    expect(change.switchedAt).toBeLessThan(peer.first.at);
    expect(peer.first.at).toBeLessThan(holder.terminal.at);
    expect(holder.release.at).toBeLessThan(sample.appliedAt);
    expect(sample.appliedAt).toBeLessThan(peer.terminal.at);
    expect(sample.appliedAt).toBeLessThan(change.drainedAt);
  }
});

it("matches room completions and scheduled results to their original dispatch", () => {
  for (const row of rows("room")) {
    expect(row.roomTurnId).toBe(row.turnId);
    expect(row.owner.model).toBe(row.threadId);
    if (row.terminal.ok) expect(row.roomText).toBe(row.text);
  }
  expect(unique(rows("routine").map(r => r.run.id))).toBe(25);
  for (const row of rows("routine")) {
    expect(row.owner.runId).toMatch(/\S/);
    expect(row.run).toMatchObject({ id: row.owner.runId, threadId: row.threadId, status: row.status });
    if (row.terminal.ok) expect(row.run.output).toBe(row.text);
  }
});

it("resumes each waiting parent once with the matching assignment and result", () => {
  expect(unique(rows("handoff").map(r => r.assignment.id))).toBe(25);
  for (const row of rows("handoff")) {
    expect(row.assignmentId).toMatch(/\S/);
    expect(row.owner.assignmentId).toBe(row.assignmentId);
    expect(row.assignment).toEqual({ id: row.assignmentId, threadId: row.threadId, reported: true,
      status: row.status, result: row.text });
    expect(row.reports).toHaveLength(1);
    expect(row.reports[0].split(row.assignmentId)).toHaveLength(2);
  }
});

it("distinguishes planned completion from explicit stops and injected executor errors", () => {
  const counts = { plannedSwitch: 0, userStop: 0, executorError: 0 };
  for (const row of matrix.rounds) {
    const { ok, reason } = row.terminal;
    const observed = ok ? "plannedSwitch" : reason === "interrupted" ? "userStop" : "executorError";
    counts[observed]++;
    expect(row.cause).toBe(observed);
    expect(row.status).toBe(ok ? "completed" : reason === "interrupted" ? "stopped" : "failed");
    if (observed === "executorError") {
      expect(reason).toBe("error");
      expect(row.errors).toEqual([expect.stringContaining("matrix failure " + row.threadId)]);
    } else {
      expect(reason).toBe(ok ? null : "interrupted");
      expect(row.errors).toEqual([]);
    }
  }
  expect(counts).toEqual({ plannedSwitch: 88, userStop: 5, executorError: 7 });
  expect(matrix.summary.outcomes).toEqual(counts);
});

it("settles each replayed terminal once and releases the bindings and resources before drain", () => {
  for (const row of matrix.rounds) {
    expect(row).toMatchObject({ terminals: 1, savedTerminals: 1, settlements: 1, unbound: 1 });
    expect(row.release).toMatchObject({ binding: true, session: true, capability: true, resource: true, steps: 0, unbound: 1 });
    expect(row.terminal.at).toBeLessThan(row.release.at);
    expect(row.release.at).toBeLessThan(matrix.changes[row.wave - 1].drainedAt);
  }
  expect(matrix.residual).toEqual({ workers: 0, instances: 0, streams: 0, owners: 0, device: 0,
    usage: 0, context: 0, capabilities: 0, direct: 0 });
  expect(matrix.summary.defects).toEqual({ misattribution: 0, duplicateSettlement: 0,
    residualReferences: 0, unexpectedInterruption: 0 });
});
