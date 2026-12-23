import { describe, expect, it } from 'vitest';
import {
  reduceHubStart,
  socialStartFromLegacy,
  ssoAuthorizationUrlParams
} from '@antasphere/chassis-server/identity';

/**
 * The SL-1 authorize-params whitelist: the ONLY thing the caller-controlled
 * `additionalParams` and `additionalData` blobs may ever contribute to the hub authorize URL is the
 * literal `prompt=none` pair (the dashboard's silent auto-connect). Every
 * other value, key, and shape is dropped — an attacker-shaped sign-in body
 * can never smuggle params (prompt=consent re-prompts, login_hint,
 * request_uri, …) into the hub redirect.
 */
describe('ssoAuthorizationUrlParams (strict whitelist)', () => {
  it("passes exactly { prompt: 'none' } for additionalData.prompt === 'none'", () => {
    expect(ssoAuthorizationUrlParams({ additionalData: { prompt: 'none' } })).toEqual({ prompt: 'none' });
  });

  it('drops every other prompt value', () => {
    for (const prompt of ['consent', 'login', 'select_account', 'NONE', 'none ', '', 0, true, null]) {
      expect(ssoAuthorizationUrlParams({ additionalData: { prompt } }), String(prompt)).toEqual({});
    }
  });

  it('never forwards extra additionalData keys — even next to a valid prompt', () => {
    expect(
      ssoAuthorizationUrlParams({
        additionalData: { prompt: 'none', login_hint: 'a@b.c', request_uri: 'https://evil.example' }
      })
    ).toEqual({ prompt: 'none' });
  });

  it('answers {} for absent/malformed bodies (plain sign-ins stay param-free)', () => {
    expect(ssoAuthorizationUrlParams(undefined)).toEqual({});
    expect(ssoAuthorizationUrlParams(null)).toEqual({});
    expect(ssoAuthorizationUrlParams({})).toEqual({});
    expect(ssoAuthorizationUrlParams({ additionalData: null })).toEqual({});
    expect(ssoAuthorizationUrlParams({ additionalData: 'none' })).toEqual({});
    expect(ssoAuthorizationUrlParams({ additionalData: ['none'] })).toEqual({});
  });

  it('reads the same pair from additionalParams, under the same rule', () => {
    expect(ssoAuthorizationUrlParams({ additionalParams: { prompt: 'none', hd: 'x' } })).toEqual({
      prompt: 'none'
    });
    for (const prompt of ['consent', 'login', 'select_account', 'NONE', '', 0, true, null]) {
      expect(ssoAuthorizationUrlParams({ additionalParams: { prompt } }), String(prompt)).toEqual({});
    }
  });
});

describe('reduceHubStart (the body the library reads)', () => {
  it('leaves the literal pair and drops every other parameter, the login hint included', () => {
    const body: Record<string, unknown> = {
      provider: 'antasphere',
      callbackURL: '/a',
      scopes: ['extra:scope'],
      loginHint: 'x@y.z',
      additionalData: { prompt: 'none', serverContext: { query: 'x' } },
      additionalParams: { prompt: 'login', request_uri: 'https://evil.example' }
    };
    reduceHubStart(body);
    expect(body).toEqual({
      provider: 'antasphere',
      callbackURL: '/a',
      scopes: ['extra:scope'],
      additionalParams: { prompt: 'none' }
    });
  });

  it('leaves no parameter at all on an interactive start', () => {
    const body: Record<string, unknown> = { provider: 'antasphere', additionalParams: { prompt: 'consent' } };
    reduceHubStart(body);
    expect(body).toEqual({ provider: 'antasphere' });
  });
});

describe('socialStartFromLegacy (a dashboard loaded before the bump)', () => {
  it('renames the provider and carries over the fields 1.6.22 read, nothing else', () => {
    expect(
      socialStartFromLegacy({
        providerId: 'antasphere',
        callbackURL: '/files',
        errorCallbackURL: '/login',
        additionalData: { prompt: 'none' },
        idToken: { token: 'x' },
        additionalParams: { prompt: 'login' },
        loginHint: 'x@y.z',
        provider: 'google'
      })
    ).toEqual({
      provider: 'antasphere',
      callbackURL: '/files',
      errorCallbackURL: '/login',
      additionalData: { prompt: 'none' }
    });
  });

  it('answers a body no provider matches for anything malformed', () => {
    for (const body of [null, undefined, 'x', 3])
      expect(socialStartFromLegacy(body)).toEqual({ provider: undefined });
  });
});
