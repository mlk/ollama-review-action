import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { annotationLevelFor, isSeverity, meetsThreshold } from '../src/types';

describe('isSeverity', () => {
  it('recognises each severity', () => {
    for (const severity of ['blocker', 'critical', 'major', 'minor', 'nit']) {
      assert.equal(isSeverity(severity), true);
    }
  });

  it('rejects unknown values', () => {
    assert.equal(isSeverity('catastrophic'), false);
    assert.equal(isSeverity(''), false);
  });
});

describe('meetsThreshold', () => {
  it('is true when the severity is at least as serious as the threshold', () => {
    assert.equal(meetsThreshold('blocker', 'critical'), true);
    assert.equal(meetsThreshold('critical', 'critical'), true);
    assert.equal(meetsThreshold('major', 'nit'), true);
  });

  it('is false when the severity is below the threshold', () => {
    assert.equal(meetsThreshold('nit', 'major'), false);
    assert.equal(meetsThreshold('minor', 'critical'), false);
  });
});

describe('annotationLevelFor', () => {
  it('maps blocker and critical to failure', () => {
    assert.equal(annotationLevelFor('blocker'), 'failure');
    assert.equal(annotationLevelFor('critical'), 'failure');
  });

  it('maps major and minor to warning', () => {
    assert.equal(annotationLevelFor('major'), 'warning');
    assert.equal(annotationLevelFor('minor'), 'warning');
  });

  it('maps nit to notice', () => {
    assert.equal(annotationLevelFor('nit'), 'notice');
  });
});
