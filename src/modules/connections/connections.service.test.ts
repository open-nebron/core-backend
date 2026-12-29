import { describe, expect, it } from 'vitest';
import { generateKeyPair, SignJWT } from 'jose';
import { verifyZenuxsSocialProof } from './connections.service.js';

describe('verifyZenuxsSocialProof (RS256 signature verification)', () => {
  it('accepts a valid RS256-signed social connection proof', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const proof = await new SignJWT({
      typ: 'zenuxs_social_proof',
      provider: 'github',
      externalId: '12345',
      username: 'octocat',
      name: 'The Octocat',
      avatar: 'https://avatars.githubusercontent.com/u/583231',
      count: 4200,
      countLabel: 'followers',
      profileUrl: 'https://github.com/octocat',
      verified: true,
      jti: 'jti-valid-1',
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://api.auth.zenuxs.in')
      .setAudience('nebron-connections')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    const res = await verifyZenuxsSocialProof(proof, {
      jwksOverride: publicKey,
      issuer: 'https://api.auth.zenuxs.in',
      allowMock: false,
    });
    expect(res.account.provider).toBe('github');
    expect(res.account.username).toBe('octocat');
    expect(res.account.count).toBe(4200);
    expect(res.account.verified).toBe(true);
    expect(res.jti).toBe('jti-valid-1');
  });

  it('rejects a proof signed by an untrusted key', async () => {
    const trusted = await generateKeyPair('RS256');
    const attacker = await generateKeyPair('RS256');
    const forged = await new SignJWT({
      typ: 'zenuxs_social_proof',
      provider: 'youtube',
      username: 'fakechannel',
      count: 9999999,
      verified: true,
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://api.auth.zenuxs.in')
      .setAudience('nebron-connections')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(attacker.privateKey);

    await expect(
      verifyZenuxsSocialProof(forged, {
        jwksOverride: trusted.publicKey,
        issuer: 'https://api.auth.zenuxs.in',
        allowMock: false,
      })
    ).rejects.toThrow(/signature verification failed/i);
  });

  it('rejects mock proofs when allowMock is false', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const mockProof = await new SignJWT({
      typ: 'zenuxs_social_proof',
      provider: 'x',
      username: 'mockuser',
      count: 100,
      verified: true,
      isMock: true,
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://api.auth.zenuxs.in')
      .setAudience('nebron-connections')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    await expect(
      verifyZenuxsSocialProof(mockProof, {
        jwksOverride: publicKey,
        issuer: 'https://api.auth.zenuxs.in',
        allowMock: false,
      })
    ).rejects.toThrow(/mock/i);
  });
});

it('only accepts activity grants on the Nebron account that initiated the link', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const proof = await new SignJWT({
    typ: 'zenuxs_social_proof', provider: 'spotify', verified: true, username: 'Singer', externalId: 'spotify-id',
  }).setProtectedHeader({ alg: 'RS256' }).setIssuer('https://api.auth.zenuxs.in')
    .setAudience('nebron-connections').setJti('one-use').setSubject('owner')
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
  await expect(verifyZenuxsSocialProof(proof, { jwksOverride: publicKey, userId: 'other' })).rejects.toThrow(/own account/);
  const verified = await verifyZenuxsSocialProof(proof, { jwksOverride: publicKey, userId: 'owner' });
  expect(verified.account.provider).toBe('spotify');
  expect(verified.account).not.toHaveProperty('jti');
});
