import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import {
  parseDefaultGateway,
  isLocalOnlyDockerInstall,
  isLocalDockerSetupRequest,
  setContainerGatewayForTests,
} from '../../lib/docker-local.js';

// A browser on the host of a local-only Docker install (compose publishes the
// port on 127.0.0.1) reaches the container from the network gateway. Setup may
// skip the code only in exactly that case; every other shape is refused.

const GATEWAY = '172.18.0.1';
const LOCAL_ENV = { FREELLMAPI_INSTALL_METHOD: 'docker', FREELLMAPI_HOST_BIND: '127.0.0.1' };

const req = (remoteAddress: string, headers: Record<string, string> = {}) => ({
  socket: { remoteAddress },
  headers,
});

beforeEach(() => setContainerGatewayForTests(GATEWAY));
afterAll(() => setContainerGatewayForTests(undefined));

describe('parseDefaultGateway', () => {
  it('reads the default route from /proc/net/route (real colima sample)', () => {
    const text =
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n' +
      'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n' +
      'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n';
    expect(parseDefaultGateway(text)).toBe('172.18.0.1');
  });

  it('returns null without a default route', () => {
    const text = 'Iface\tDestination\tGateway\n' + 'eth0\t000012AC\t00000000\t0001\n';
    expect(parseDefaultGateway(text)).toBeNull();
    expect(parseDefaultGateway('')).toBeNull();
  });
});

describe('isLocalOnlyDockerInstall', () => {
  it('accepts the compose default and other loopback binds compose accepts', () => {
    expect(isLocalOnlyDockerInstall(LOCAL_ENV)).toBe(true);
    expect(isLocalOnlyDockerInstall({ ...LOCAL_ENV, FREELLMAPI_HOST_BIND: '127.0.0.2' })).toBe(true);
    expect(isLocalOnlyDockerInstall({ ...LOCAL_ENV, FREELLMAPI_HOST_BIND: '::1' })).toBe(true);
    expect(isLocalOnlyDockerInstall({ ...LOCAL_ENV, FREELLMAPI_HOST_BIND: '[::1]' })).toBe(true);
  });

  it('refuses a missing bind (plain docker run, old compose file)', () => {
    expect(isLocalOnlyDockerInstall({ FREELLMAPI_INSTALL_METHOD: 'docker' })).toBe(false);
    expect(isLocalOnlyDockerInstall({ ...LOCAL_ENV, FREELLMAPI_HOST_BIND: '' })).toBe(false);
  });

  it('refuses all-interfaces and LAN binds', () => {
    for (const bind of ['0.0.0.0', '::', '[::]', '192.168.1.20', '10.0.0.5', 'localhost']) {
      expect(isLocalOnlyDockerInstall({ ...LOCAL_ENV, FREELLMAPI_HOST_BIND: bind })).toBe(false);
    }
  });

  it('refuses outside the Docker image, even with the bind set', () => {
    expect(isLocalOnlyDockerInstall({ FREELLMAPI_HOST_BIND: '127.0.0.1' })).toBe(false);
    expect(isLocalOnlyDockerInstall({ ...LOCAL_ENV, FREELLMAPI_INSTALL_METHOD: 'npm' })).toBe(false);
  });
});

describe('isLocalDockerSetupRequest', () => {
  it('accepts a host browser: peer is the gateway, no proxy headers', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY), LOCAL_ENV)).toBe(true);
    expect(isLocalDockerSetupRequest(req('::ffff:' + GATEWAY), LOCAL_ENV)).toBe(true);
  });

  it('refuses when the bind env is missing', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY), { FREELLMAPI_INSTALL_METHOD: 'docker' })).toBe(false);
  });

  it('refuses a 0.0.0.0 bind (LAN traffic also arrives from the gateway)', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY), { ...LOCAL_ENV, FREELLMAPI_HOST_BIND: '0.0.0.0' })).toBe(false);
  });

  it('refuses a non-docker install', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY), { FREELLMAPI_HOST_BIND: '127.0.0.1' })).toBe(false);
  });

  it('refuses another container on the compose network (its own address)', () => {
    expect(isLocalDockerSetupRequest(req('172.18.0.3'), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req('::ffff:172.18.0.3'), LOCAL_ENV)).toBe(false);
  });

  it('refuses any other peer, and an unknown gateway', () => {
    expect(isLocalDockerSetupRequest(req('203.0.113.7'), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(''), LOCAL_ENV)).toBe(false);
    setContainerGatewayForTests(null);
    expect(isLocalDockerSetupRequest(req(GATEWAY), LOCAL_ENV)).toBe(false);
  });

  it('refuses a remote X-Forwarded-For hop, in any position', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-forwarded-for': '203.0.113.7' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-forwarded-for': '203.0.113.7, 127.0.0.1' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-forwarded-for': '127.0.0.1, 203.0.113.7' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-forwarded-for': 'garbage' }), LOCAL_ENV)).toBe(false);
  });

  it('allows loopback-only X-Forwarded-For hops', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-forwarded-for': '127.0.0.1' }), LOCAL_ENV)).toBe(true);
  });

  it('refuses a remote X-Real-IP', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-real-ip': '203.0.113.7' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { 'x-real-ip': '127.0.0.1' }), LOCAL_ENV)).toBe(true);
  });

  it('refuses a Forwarded header naming a remote or unknown client', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'for=203.0.113.7;proto=https' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'for="[2001:db8::1]:4711"' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'for=unknown' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'proto=https' }), LOCAL_ENV)).toBe(false);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'for=127.0.0.1, for=198.51.100.2' }), LOCAL_ENV)).toBe(false);
  });

  it('allows a Forwarded header naming only loopback clients', () => {
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'for=127.0.0.1' }), LOCAL_ENV)).toBe(true);
    expect(isLocalDockerSetupRequest(req(GATEWAY, { forwarded: 'for="[::1]:4711"' }), LOCAL_ENV)).toBe(true);
  });
});
