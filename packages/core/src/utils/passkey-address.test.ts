import { describe, expect, it } from 'vitest';

import {
  checkPasskeyAddress,
  checkPasskeySite,
  passkeyDefaultOrigins,
  passkeyRpIdUsable,
  resolvePasskeySite,
} from './passkey-address.js';

const EMPTY = { rpId: '', origins: [] };

describe('패스키를 쓸 수 있는 주소', () => {
  it('https 이름·localhost는 되고, http·IP는 이유와 함께 안 된다', () => {
    expect(checkPasskeyAddress('https://fieldstack.example.ts.net', EMPTY)).toEqual({
      ok: true,
      rpId: 'fieldstack.example.ts.net',
      origin: 'https://fieldstack.example.ts.net',
    });
    expect(checkPasskeyAddress('http://localhost:3160', EMPTY)).toEqual({
      ok: true,
      rpId: 'localhost',
      origin: 'http://localhost:3160',
    });
    expect(checkPasskeyAddress('http://nas.local:3000', EMPTY)).toEqual({
      ok: false,
      issue: 'insecure',
    });
    expect(checkPasskeyAddress('http://127.0.0.1:3160', EMPTY)).toEqual({
      ok: false,
      issue: 'ip_address',
    });
    expect(checkPasskeyAddress('https://192.168.0.5', EMPTY)).toEqual({
      ok: false,
      issue: 'ip_address',
    });
    expect(checkPasskeyAddress('https://[::1]:3000', EMPTY)).toEqual({
      ok: false,
      issue: 'ip_address',
    });
    expect(checkPasskeyAddress('null', EMPTY)).toEqual({ ok: false, issue: 'invalid' });
    // localhost처럼 보이게 만든 이름은 localhost가 아니다
    expect(checkPasskeyAddress('http://localhost.evil.test', EMPTY)).toEqual({
      ok: false,
      issue: 'insecure',
    });
  });

  it('서버 설정의 주소이 있으면 그 주소와 localhost만', () => {
    const [origin] = passkeyDefaultOrigins(['https://fs.example.com/']);
    expect(origin).toBe('https://fs.example.com');
    const pub = resolvePasskeySite(EMPTY, [origin!]);
    expect(checkPasskeyAddress('https://fs.example.com', pub).ok).toBe(true);
    expect(checkPasskeyAddress('http://localhost:3000', pub).ok).toBe(true);
    // 다른 이름·다른 포트·http·IP
    for (const other of [
      'https://evil.example.com',
      'https://fs.example.com:8443',
      'http://fs.example.com',
      'http://192.168.0.5:3000',
    ]) {
      expect(checkPasskeyAddress(other, pub)).toEqual({ ok: false, issue: 'other_address' });
    }
  });

  it('패스키에 쓸 수 없는 서버 설정의 주소(http·IP)은 정해 두지 않은 것으로 본다', () => {
    expect(passkeyDefaultOrigins(['http://192.168.0.5:3000'])).toEqual([]);
    expect(passkeyDefaultOrigins(['http://nas.local'])).toEqual([]);
    expect(passkeyDefaultOrigins([undefined])).toEqual([]);
  });
});

describe('보안 탭에 적은 RP ID·허용된 오리진', () => {
  const PUBLIC = 'https://fs.example.com';

  it('적은 값이 서버 설정의 주소보다 먼저이고, 비어 있으면 서버 설정의 주소이나 연 주소를 쓴다', () => {
    expect(resolvePasskeySite(EMPTY, [])).toEqual(EMPTY);
    expect(resolvePasskeySite(EMPTY, [PUBLIC])).toEqual({ rpId: '', origins: [PUBLIC] });
    const saved = { rpId: 'home.test', origins: ['https://a.home.test'] };
    expect(resolvePasskeySite(saved, [PUBLIC])).toEqual(saved);
    // RP ID만: 서버 설정의 주소이 그 도메인이면 그 주소로, 아니면 RP ID와 같은 이름의 주소로
    expect(resolvePasskeySite({ rpId: 'example.com', origins: [] }, [PUBLIC])).toEqual({
      rpId: 'example.com',
      origins: [PUBLIC],
    });
    expect(resolvePasskeySite({ rpId: 'home.test', origins: [] }, [PUBLIC])).toEqual({
      rpId: 'home.test',
      origins: [],
    });
  });

  it('허용된 오리진에서는 적은 RP ID를 쓰고, 목록에 없는 주소는 막는다 (localhost는 됨)', () => {
    const site = { rpId: 'home.test', origins: ['https://a.home.test', 'https://b.home.test:8443'] };
    expect(checkPasskeyAddress('https://b.home.test:8443', site)).toEqual({
      ok: true,
      rpId: 'home.test',
      origin: 'https://b.home.test:8443',
    });
    for (const other of ['https://home.test', 'https://c.home.test', 'http://a.home.test', PUBLIC])
      expect(checkPasskeyAddress(other, site)).toEqual({ ok: false, issue: 'other_address' });
    expect(checkPasskeyAddress('http://localhost:3160', site)).toMatchObject({ rpId: 'localhost' });
    // RP ID를 비우면 오리진마다 자기 이름
    expect(checkPasskeyAddress('https://a.home.test', { ...site, rpId: '' })).toMatchObject({
      rpId: 'a.home.test',
    });
  });

  it('RP ID만 적으면 같은 이름만 — 하위 도메인으로 저절로 넓히지 않는다', () => {
    const site = { rpId: 'home.test', origins: [] };
    expect(checkPasskeyAddress('https://home.test:8443', site)).toMatchObject({ rpId: 'home.test' });
    expect(checkPasskeyAddress('https://evil.home.test', site).ok).toBe(false);
  });

  it('등록한 RP ID를 지금 규칙에서 쓸 수 있는지', () => {
    expect(passkeyRpIdUsable('old.test', EMPTY)).toBe(true);
    expect(passkeyRpIdUsable('localhost', { rpId: 'home.test', origins: [] })).toBe(true);
    expect(passkeyRpIdUsable('home.test', { rpId: 'home.test', origins: [] })).toBe(true);
    expect(passkeyRpIdUsable('a.home.test', { rpId: 'home.test', origins: [] })).toBe(false);
    const origins = ['https://a.home.test:8443'];
    expect(passkeyRpIdUsable('a.home.test', { rpId: '', origins })).toBe(true);
    expect(passkeyRpIdUsable('old.test', { rpId: '', origins })).toBe(false);
  });

  it('저장할 모양으로 다듬는다', () => {
    expect(checkPasskeySite({ rpId: '  ', origins: ['', ' '] })).toEqual({ ok: true, site: EMPTY });
    expect(
      checkPasskeySite({
        rpId: ' Home.TEST ',
        origins: ['https://A.home.test/', 'https://a.home.test:443', '', 'https://home.test:8443'],
      }),
    ).toEqual({
      ok: true,
      site: { rpId: 'home.test', origins: ['https://a.home.test', 'https://home.test:8443'] },
    });
    expect(checkPasskeySite({ rpId: '가계부.test', origins: [] })).toMatchObject({
      ok: true,
      site: { rpId: expect.stringMatching(/^xn--/) },
    });
    expect(checkPasskeySite({ rpId: 'localhost', origins: ['http://localhost:3160'] }).ok).toBe(true);
  });

  it.each([
    ['https://home.test', 'scheme'],
    ['home.test:3000', 'port'],
    ['192.168.0.5', 'ip_address'],
    ['127.1', 'ip_address'],
    ['::1', 'ip_address'],
    ['[::1]', 'ip_address'],
    ['home.test/path', 'invalid'],
    ['home test', 'invalid'],
    ['-home.test', 'invalid'],
    ['home..test', 'invalid'],
    ['*.home.test', 'invalid'],
  ])('RP ID "%s"는 받지 않는다 (%s)', (rpId, issue) => {
    expect(checkPasskeySite({ rpId, origins: [] })).toEqual({
      ok: false,
      issues: [{ field: 'rpId', issue, value: rpId }],
    });
  });

  it.each([
    ['http://a.home.test', 'insecure'],
    ['https://192.168.0.5', 'ip_address'],
    ['http://127.0.0.1:3160', 'ip_address'],
    ['a.home.test', 'invalid'],
    ['ftp://a.home.test', 'invalid'],
    ['https://user:pw@a.home.test', 'invalid'],
    ['https://*.home.test', 'invalid'],
    ['https://a.home.test/login', 'path'],
    ['https://other.test', 'outside_rp_id'],
    ['https://evilhome.test', 'outside_rp_id'],
    ['http://localhost:3160', 'outside_rp_id'],
  ])('오리진 "%s"는 받지 않는다 (%s)', (origin, issue) => {
    expect(checkPasskeySite({ rpId: 'home.test', origins: ['https://home.test', origin] })).toEqual({
      ok: false,
      issues: [{ field: 'origins', issue, value: origin }],
    });
  });

  it('한 마디 RP ID는 하위 도메인을 받지 않고, 오리진은 20개까지', () => {
    expect(checkPasskeySite({ rpId: 'test', origins: ['https://home.test'] })).toMatchObject({
      ok: false,
      issues: [{ issue: 'outside_rp_id' }],
    });
    const many = Array.from({ length: 21 }, (_, i) => `https://h${i}.home.test`);
    expect(checkPasskeySite({ rpId: '', origins: many })).toMatchObject({ issues: [{ issue: 'too_many' }] });
    expect(checkPasskeySite({ rpId: '', origins: many.slice(1) }).ok).toBe(true);
  });
});
