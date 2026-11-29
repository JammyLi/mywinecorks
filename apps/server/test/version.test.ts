import { execFileSync } from 'node:child_process';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_VERSION } from '@mwc/shared';
import { makeServer, type Server } from './helpers.ts';

let s: Server;
afterEach(() => s?.cleanup());

describe('version (MyWines: which version is running)', () => {
  it('health tells the version, the git commit and when the server started', async () => {
    s = makeServer();
    const r = (await request(s.app).get('/api/health').expect(200)).body;
    expect(r.version).toBe(APP_VERSION);
    const head = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim();
    expect(r.build.commit).toBe(head);
    expect(Date.parse(r.build.committedAt)).toBeGreaterThan(0);
    expect(Date.parse(r.started)).toBeLessThanOrEqual(Date.now());
  });
});
