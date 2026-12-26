import crypto from 'node:crypto';

// ── 시험용 소프트웨어 패스키 인증기 ─────────────────────────────────
//
// 브라우저·기기 대신 WebAuthn 응답을 만든다 (ES256, 증명 'none').
// 서명은 진짜라서 서버의 @simplewebauthn/server 확인을 그대로 지난다. 운영 코드에서는 쓰지 않는다.

type Cbor = number | string | Buffer | Map<number | string, Cbor>;

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  return Buffer.from([(major << 5) | 25, value >> 8, value & 0xff]);
}

function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string')
    return Buffer.concat([cborHead(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  return Buffer.concat([
    cborHead(5, value.size),
    ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]),
  ]);
}

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest();

interface Credential {
  id: Buffer;
  rpId: string;
  userHandle: string;
  privateKey: crypto.KeyObject;
  publicKey: Buffer;
}

export interface SoftOptions {
  /** 브라우저가 연 주소 */
  origin: string;
  /** 사용자 확인(지문·PIN)을 했는지 (기본 true) */
  userVerified?: boolean;
}

export class SoftAuthenticator {
  /** 지금 서명 횟수. 낮추면 복제된 인증기를 흉내 낼 수 있다 */
  public counter = 0;
  public credential: Credential | null = null;

  /** navigator.credentials.create() */
  public create(
    options: { challenge: string; rp: { id?: string }; user: { id: string } },
    soft: SoftOptions,
  ) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = cbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
    const rpId = options.rp.id ?? new URL(soft.origin).hostname;
    this.credential = {
      id: crypto.randomBytes(32),
      rpId,
      userHandle: options.user.id,
      privateKey,
      publicKey: cose,
    };
    const { id } = this.credential;
    const idLength = Buffer.from([id.length >> 8, id.length & 0xff]);
    const authData = Buffer.concat([
      this.authData(soft, 0x40),
      Buffer.alloc(16),
      idLength,
      id,
      cose,
    ]);
    const attestation = new Map<string, Cbor>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]);
    return {
      id: id.toString('base64url'),
      rawId: id.toString('base64url'),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: this.clientData('webauthn.create', options.challenge, soft).toString(
          'base64url',
        ),
        attestationObject: cbor(attestation).toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  /** navigator.credentials.get() */
  public get(options: { challenge: string }, soft: SoftOptions) {
    const { credential } = this;
    if (!credential) throw new Error('SoftAuthenticator: no credential');
    const authData = this.authData(soft, 0);
    const clientData = this.clientData('webauthn.get', options.challenge, soft);
    const signature = crypto.sign(
      'sha256',
      Buffer.concat([authData, sha256(clientData)]),
      credential.privateKey,
    );
    return {
      id: credential.id.toString('base64url'),
      rawId: credential.id.toString('base64url'),
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle: credential.userHandle,
      },
    };
  }

  private clientData(type: string, challenge: string, soft: SoftOptions): Buffer {
    return Buffer.from(
      JSON.stringify({ type, challenge, origin: soft.origin, crossOrigin: false }),
    );
  }

  private authData(soft: SoftOptions, extraFlags: number): Buffer {
    this.counter += 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const flags = 0x01 | (soft.userVerified === false ? 0 : 0x04) | extraFlags;
    return Buffer.concat([sha256(this.credential!.rpId), Buffer.from([flags]), count]);
  }
}
