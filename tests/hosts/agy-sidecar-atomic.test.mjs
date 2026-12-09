import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installForAgyHost,
  LEGACY_AGY_SIDECARS,
  pruneLegacyAgySidecars,
  writeJsonFileAtomic,
} from '../../src/hosts/install/installer.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';

const AGY_DISCOVERED = {
  agy: { id: 'agy', installed: true, binary: FAKE_FILES.agy, version: '1.5.5', phase: 1 },
};

function withTmp(prefix, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('installForAgyHost atomically updates sidecar.json and enforces boundary safety', () =>
  withTmp('cospan-sidecar-atomic-', (tmp) => {
    assert.deepEqual(LEGACY_AGY_SIDECARS, []);
    const first = installForAgyHost({ discovered: AGY_DISCOVERED, pluginsRoot: tmp });
    const sidecarPath = first.sidecar;
    const sidecarDir = path.dirname(sidecarPath);
    const sidecarsRoot = path.dirname(sidecarDir);
    const initialDirIno = fs.statSync(sidecarDir).ino;
    const mixedDir = path.join(sidecarsRoot, 'COSPAN_BOARD');
    const thirdDir = path.join(sidecarsRoot, 'third_party');
    const legacyDir = path.join(sidecarsRoot, 'legacy_board');
    for (const [dir, file, body] of [
      [mixedDir, 'marker.txt', 'keep'],
      [thirdDir, 'sidecar.json', '{"thirdParty":true}\n'],
      [legacyDir, 'sidecar.json', '{"legacy":true}\n'],
    ]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), body);
    }
    const second = installForAgyHost({ discovered: AGY_DISCOVERED, pluginsRoot: tmp });
    assert.equal(second.sidecar, sidecarPath);
    assert.equal(fs.statSync(sidecarDir).ino, initialDirIno);
    assert.equal(fs.readFileSync(path.join(mixedDir, 'marker.txt'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(thirdDir, 'sidecar.json')), true);
    assert.equal(fs.existsSync(legacyDir), true);
    const sibling = path.join(path.dirname(sidecarsRoot), 'x');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'sibling');
    pruneLegacyAgySidecars(sidecarsRoot, ['legacy_board', 'COSPAN_BOARD', 'cospan_board', '../x']);
    assert.equal(fs.existsSync(legacyDir), false);
    assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'sibling');
    assert.equal(fs.readFileSync(path.join(mixedDir, 'marker.txt'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(thirdDir, 'sidecar.json')), true);
    assert.equal(JSON.parse(fs.readFileSync(sidecarPath, 'utf8')).display_name, 'Cospan');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'safe');
    const mk = (n) => path.join(tmp, `plugins-${n}`, 'cospan', 'sidecars');
    const [scA, scB, scC] = ['a', 'b', 'c'].map(mk);
    for (const n of ['a', 'b', 'c']) {
      const skills = path.join(tmp, `plugins-${n}`, 'cospan', 'skills');
      fs.mkdirSync(skills, { recursive: true });
      fs.writeFileSync(path.join(skills, 'keep.txt'), `keep-${n}`);
    }
    fs.mkdirSync(path.dirname(scA), { recursive: true });
    fs.symlinkSync(outside, scA, linkType);
    fs.mkdirSync(scB, { recursive: true });
    fs.symlinkSync(outside, path.join(scB, 'cospan_board'), linkType);
    fs.mkdirSync(scC, { recursive: true });
    fs.writeFileSync(path.join(scC, 'cospan_board'), 'file');
    for (const [n, re] of [
      ['a', /symlink/],
      ['b', /symlink/],
      ['c', /non-directory/],
    ]) {
      const pluginsRoot = path.join(tmp, `plugins-${n}`);
      assert.throws(() => installForAgyHost({ discovered: AGY_DISCOVERED, pluginsRoot }), re);
      assert.equal(
        fs.readFileSync(path.join(pluginsRoot, 'cospan', 'skills', 'keep.txt'), 'utf8'),
        `keep-${n}`
      );
    }
    fs.symlinkSync(outside, path.join(scB, 'legacy_link'), linkType);
    for (const args of [
      [scB, ['legacy_link']],
      [scA, ['keep.txt']],
      [path.join(tmp, 'no'), ['x']],
    ]) {
      pruneLegacyAgySidecars(...args);
    }
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'safe');
    assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'sibling');

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const priorText = fs.readFileSync(sidecarPath, 'utf8');
      fs.chmodSync(sidecarDir, 0o555);
      fs.mkdirSync(path.join(scB, 'legacy_ro'));
      fs.chmodSync(scB, 0o555);
      try {
        assert.throws(
          () => installForAgyHost({ discovered: AGY_DISCOVERED, pluginsRoot: tmp }),
          /atomically/
        );
        assert.equal(fs.readFileSync(sidecarPath, 'utf8'), priorText);
        assert.doesNotThrow(() => pruneLegacyAgySidecars(scB, ['legacy_ro']));
      } finally {
        fs.chmodSync(sidecarDir, 0o755);
        fs.chmodSync(scB, 0o755);
      }
    }
  }));

test('writeJsonFileAtomic uses retry paths, avoids missing-file window, and cleans tmp', () =>
  withTmp('cospan-json-atomic-', (tmp) => {
    const [origRead, origRename] = [fs.readFileSync, fs.renameSync];
    try {
      const filePath = path.join(tmp, 'sidecars', 'cospan_board', 'sidecar.json');
      const original = { display_name: 'Cospan', version: 1 };
      writeJsonFileAtomic(filePath, original);
      const originalText = fs.readFileSync(filePath, 'utf8');
      let [readFails, renameFails, rmFails] = [1, 1, 1];
      fs.readFileSync = (...a) => {
        if (readFails-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return origRead(...a);
      };
      fs.renameSync = (...a) => {
        if (renameFails-- > 0) throw Object.assign(new Error('perm'), { code: 'EPERM' });
        return origRename(...a);
      };
      writeJsonFileAtomic(filePath, { display_name: 'Cospan', version: 2 });
      [fs.readFileSync, fs.renameSync] = [origRead, origRename];
      assert.deepEqual([readFails, renameFails], [-1, -1]);
      assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).version, 2);

      const seen = [];
      const hook =
        (fn, name) =>
        (...a) => (seen.push([name, fs.existsSync(filePath)]), fn(...a));
      writeJsonFileAtomic(filePath, original, {
        ...fs,
        writeFileSync: hook(fs.writeFileSync, 'write'),
        readFileSync: hook(fs.readFileSync, 'read'),
        renameSync: hook(fs.renameSync, 'rename'),
      });
      assert.deepEqual(seen, [
        ['write', true],
        ['read', true],
        ['rename', true],
      ]);
      const retryRm = (...a) => {
        if (rmFails-- > 0) throw Object.assign(new Error('rm busy'), { code: 'EACCES' });
        return fs.rmSync(...a);
      };
      const boom = (msg, code) => () => {
        throw Object.assign(new Error(msg), { code });
      };
      for (const [patch, re] of [
        [{ writeFileSync: boom('full', 'ENOSPC') }, /full/],
        [{ readFileSync: () => '{"bad":', rmSync: retryRm }, /atomically write/],
        [{ renameSync: boom('locked', 'EBUSY') }, /locked/],
      ]) {
        assert.throws(
          () => writeJsonFileAtomic(filePath, { version: 99 }, { ...fs, ...patch }),
          re
        );
        assert.equal(fs.readFileSync(filePath, 'utf8'), originalText);
        assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['sidecar.json']);
      }
      assert.equal(rmFails, -1);
    } finally {
      [fs.readFileSync, fs.renameSync] = [origRead, origRename];
    }
  }));
