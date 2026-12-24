import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { computeSystemResources } from '../server/tools.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;

test('computeSystemResources: low memory forces single agent', () => {
  const r = computeSystemResources({
    totalMemBytes: 16 * GB,
    freeMemBytes: 2 * GB,
    cpuCount: 8,
    activeTasks: 0,
  });
  assert.equal(r.totalMemoryMB, 16 * 1024);
  assert.equal(r.freeMemoryMB, 2048);
  assert.equal(r.freeMemoryRatio, 0.125);
  assert.equal(r.cpuCount, 8);
  assert.equal(r.activeTasks, 0);
  assert.equal(r.recommendedMaxParallel, 1);
  assert.equal(r.availableParallelSlots, 1);
});

test('computeSystemResources: medium memory yields two slots', () => {
  const r = computeSystemResources({
    totalMemBytes: 16 * GB,
    freeMemBytes: 6 * GB,
    cpuCount: 8,
    activeTasks: 0,
  });
  assert.equal(r.freeMemoryMB, 6144);
  assert.equal(r.recommendedMaxParallel, 2);
  assert.equal(r.availableParallelSlots, 2);
});

test('computeSystemResources: abundant memory is capped at 4', () => {
  const r = computeSystemResources({
    totalMemBytes: 32 * GB,
    freeMemBytes: 16 * GB,
    cpuCount: 16,
    activeTasks: 0,
  });
  assert.equal(r.recommendedMaxParallel, 4);
  assert.equal(r.availableParallelSlots, 4);
  assert.equal(r.freeMemoryRatio, 0.5);
});

test('computeSystemResources: low CPU count forces single agent', () => {
  const r = computeSystemResources({
    totalMemBytes: 32 * GB,
    freeMemBytes: 16 * GB,
    cpuCount: 2,
    activeTasks: 0,
  });
  assert.equal(r.cpuCount, 2);
  assert.equal(r.recommendedMaxParallel, 1);
  assert.equal(r.availableParallelSlots, 1);
});

test('computeSystemResources: active tasks reduce available slots without going negative', () => {
  const partlyBusy = computeSystemResources({
    totalMemBytes: 32 * GB,
    freeMemBytes: 16 * GB,
    cpuCount: 16,
    activeTasks: 2,
  });
  assert.equal(partlyBusy.activeTasks, 2);
  assert.equal(partlyBusy.recommendedMaxParallel, 4);
  assert.equal(partlyBusy.availableParallelSlots, 2);

  const saturated = computeSystemResources({
    totalMemBytes: 32 * GB,
    freeMemBytes: 16 * GB,
    cpuCount: 16,
    activeTasks: 10,
  });
  assert.equal(saturated.activeTasks, 10);
  assert.equal(saturated.availableParallelSlots, 0);
});

test('computeSystemResources: defaults to live os metrics with sane ranges', () => {
  const r = computeSystemResources();
  assert.equal(r.totalMemoryMB, Math.round(os.totalmem() / MB));
  assert.ok(Number.isInteger(r.totalMemoryMB) && r.totalMemoryMB > 0);
  assert.ok(Number.isInteger(r.freeMemoryMB) && r.freeMemoryMB >= 0);
  assert.ok(r.freeMemoryRatio >= 0 && r.freeMemoryRatio <= 1);
  assert.equal(r.cpuCount, Math.max(1, os.cpus().length));
  assert.equal(r.activeTasks, 0);
  assert.ok(r.recommendedMaxParallel >= 1 && r.recommendedMaxParallel <= 4);
  assert.equal(r.availableParallelSlots, r.recommendedMaxParallel);
});
