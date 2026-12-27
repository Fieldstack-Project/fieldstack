import { describe, expect, it } from 'vitest';

import { httpHostKind, isPrivateIp, needsPrivateHttp } from './private-address.js';

const kindOf = (url: string) => httpHostKind(new URL(url).hostname);

describe('내부망 주소', () => {
  it('사설·링크 로컬 IP와 내부 이름만 내부로 본다', () => {
    for (const host of [
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.10:9000',
      '169.254.1.1',
      '100.64.0.1:9000',
      '100.127.255.254',
      '[fd7a:115c:a1e0::1]',
      '[fd12:3456::1]',
      '[fc00::1]',
      '[fe80::1]',
      '[febf::1]',
      '[::ffff:192.168.0.10]',
      'authentik',
      'authentik.lan',
      'AUTH.Local:9000',
      'sso.home.arpa',
      'sso.internal.',
      'authentik.tail1234.ts.net',
      '0x0a000001',
    ])
      expect(kindOf(`http://${host}`), host).toBe('private');
  });

  it('공인 주소와 비슷하게 꾸민 이름은 아니다', () => {
    for (const host of [
      '8.8.8.8',
      '172.15.0.1',
      '172.32.0.1',
      '192.169.0.1',
      '169.253.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '0.0.0.0',
      '[::]',
      '[2001:db8::1]',
      '[fec0::1]',
      '[::ffff:8.8.8.8]',
      'id.example.test',
      '192.168.0.10.example.test',
      'authentik.lan.example.test',
      'home.arpa.example.test',
      'ts.net.example.test',
      'evilts.net',
    ])
      expect(kindOf(`http://${host}`), host).toBe('public');
  });

  it('이 컴퓨터는 따로 (허용과 상관없이 됨)', () => {
    for (const host of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '[::1]'])
      expect(kindOf(`http://${host}`), host).toBe('loopback');
  });

  it('DNS가 돌려주는 모양의 IP', () => {
    for (const ip of ['127.0.0.1', '::1', 'fe80::1%eth0', '::ffff:10.0.0.1', '100.100.1.2', '::ffff:100.64.0.1', 'FD00::1'])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ['1.1.1.1', '::ffff:1.1.1.1', '2606:4700::1111', '', 'authentik.lan', '10.0.0.999'])
      expect(isPrivateIp(ip), ip).toBe(false);
  });

  it('허용이 있어야 하는 주소: 내부의 http만', () => {
    expect(needsPrivateHttp('http://192.168.0.10:9000/application/o/fieldstack/')).toBe(true);
    for (const url of ['https://192.168.0.10', 'http://127.0.0.1:9000', 'http://id.example.test', 'x', ''])
      expect(needsPrivateHttp(url), url).toBe(false);
  });
});
