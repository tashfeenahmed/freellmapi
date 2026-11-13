import { describe, expect, it } from 'vitest';
import {
  AUTH_JSON_PROVIDER_MAP,
  detectPlatform,
  detectPlatformFromValue,
  looksLikeApiKey,
  parseAuthJson,
  parseCsv,
  parseDotEnv,
  parseExportJson,
  parseJson,
  parseKeysFromFile,
  stripJsoncComments,
  stripTrailingCommas,
} from '../../lib/key-parser.js';

describe('key parser', () => {
  it('imports Varosity keys by environment name or provider alias', () => {
    expect(detectPlatform('VAROSITY_')).toBe('varosity');
    expect(AUTH_JSON_PROVIDER_MAP['varosity.ai']).toBe('varosity');
    expect(parseKeysFromFile('VAROSITY_API_KEY=vsk_test_not_a_real_key_12345', '.env').keys).toEqual([
      expect.objectContaining({ platform: 'varosity', rawKey: 'VAROSITY_API_KEY=vsk_test_not_a_real_key_12345' }),
    ]);
  });
  it('imports LLM7 keys and maps the former AUTH_JSON holes', () => {
    expect(detectPlatform('LLM7_')).toBe('llm7');
    expect(parseKeysFromFile('LLM7_API_KEY=llm7-test-not-a-real-key-12345', '.env').keys).toEqual([
      expect.objectContaining({ platform: 'llm7', rawKey: 'LLM7_API_KEY=llm7-test-not-a-real-key-12345' }),
    ]);
    expect(AUTH_JSON_PROVIDER_MAP.llm7).toBe('llm7');
    expect(AUTH_JSON_PROVIDER_MAP.agnes).toBe('agnes');
    expect(AUTH_JSON_PROVIDER_MAP.routeway).toBe('routeway');
    expect(AUTH_JSON_PROVIDER_MAP.bazaarlink).toBe('bazaarlink');
  });
  it('maps kilo, zhipu and cohere auth.json providers and detects bare nvapi-/rc- keys by value', () => {
    expect(AUTH_JSON_PROVIDER_MAP.kilo).toBe('kilo');
    expect(AUTH_JSON_PROVIDER_MAP['kilo-code']).toBe('kilo');
    expect(AUTH_JSON_PROVIDER_MAP.zhipu).toBe('zhipu');
    expect(AUTH_JSON_PROVIDER_MAP['z-ai']).toBe('zhipu');
    expect(AUTH_JSON_PROVIDER_MAP.cohere).toBe('cohere');
    expect(detectPlatformFromValue('nvapi-abcdefgh1234')).toBe('nvidia');
    expect(detectPlatformFromValue('rc-' + 'a'.repeat(48))).toBe('radeon');
    expect(detectPlatformFromValue('rc-short')).toBeNull();
    expect(detectPlatformFromValue('sk-some-other-key')).toBeNull();
    const result = parseKeysFromFile('SOME_KEY=nvapi-abcdefgh1234\nOTHER_KEY=rc-' + 'b'.repeat(48), 'keys.env');
    expect(result.keys.map(k => k.platform)).toEqual(['nvidia', 'radeon']);
    const auth = parseAuthJson(JSON.stringify({
      credential_pool: {
        kilo: [{ id: '1', label: 'Kilo', auth_type: 'api_key', access_token: 'kilo-test' }],
        cohere: [{ id: '2', label: 'Cohere', auth_type: 'api_key', access_token: 'cohere-test' }],
        unknownname: [{ id: '3', label: 'Nvidia', auth_type: 'api_key', access_token: 'nvapi-abcdefgh1234' }],
      },
    }));
    expect(auth.keys.map(k => k.platform)).toEqual(['kilo', 'cohere', 'nvidia']);
  });

  it('parses dotenv key/value files', () => {
    expect(parseDotEnv('GOOGLE_API_KEY="ai-test"\nGROQ_API_KEY=gsk-test # comment')).toEqual([
      { key: 'GOOGLE_API_KEY', value: 'ai-test' },
      { key: 'GROQ_API_KEY', value: 'gsk-test' },
    ]);
  });

  it('unquotes dotenv values that carry an inline comment', () => {
    expect(parseDotEnv('GOOGLE_API_KEY="ai-test" # primary\nGROQ_API_KEY=\'gsk-test\'  # backup')).toEqual([
      { key: 'GOOGLE_API_KEY', value: 'ai-test' },
      { key: 'GROQ_API_KEY', value: 'gsk-test' },
    ]);
  });

  it('drops a leading export from shell-style dotenv lines', () => {
    expect(parseDotEnv('export GROQ_API_KEY=gsk-test\nexport\tGOOGLE_API_KEY="ai-test" # primary')).toEqual([
      { key: 'GROQ_API_KEY', value: 'gsk-test' },
      { key: 'GOOGLE_API_KEY', value: 'ai-test' },
    ]);
    const result = parseKeysFromFile('export GROQ_API_KEY=gsk_test1234567890', '.env');
    expect(result.keys).toEqual([
      expect.objectContaining({ rawKey: 'GROQ_API_KEY=gsk_test1234567890', platform: 'groq' }),
    ]);
  });

  it('keeps a # that is inside the quotes', () => {
    expect(parseDotEnv('NVIDIA_API_KEY="nv # test"')).toEqual([
      { key: 'NVIDIA_API_KEY', value: 'nv # test' },
    ]);
  });

  it('drops an opening quote whose closing quote was lost', () => {
    // Editor auto-quoting or a truncated paste yields `KEY="sk-abc` — the
    // credential must not import with the `"` glued to its front.
    expect(parseDotEnv('OPENAI_API_KEY="sk-abc123')).toEqual([
      { key: 'OPENAI_API_KEY', value: 'sk-abc123' },
    ]);
    expect(parseDotEnv("GROQ_API_KEY='gsk-abc123")).toEqual([
      { key: 'GROQ_API_KEY', value: 'gsk-abc123' },
    ]);
    // ...and the same line with a trailing inline comment.
    expect(parseDotEnv('OPENAI_API_KEY="sk-abc123 # primary')).toEqual([
      { key: 'OPENAI_API_KEY', value: 'sk-abc123' },
    ]);
    // The end-to-end import path: the value feeds the router as-is.
    const result = parseKeysFromFile('GROQ_API_KEY="gsk_te...7890', '.env');
    expect(result.keys).toEqual([
      expect.objectContaining({ rawKey: 'GROQ_API_KEY=gsk_te...7890', platform: 'groq' }),
    ]);
  });

  it('parses flat JSON string values', () => {
    expect(parseJson(JSON.stringify({ MISTRAL_API_KEY: 'mist-test', PORT: 3001 }))).toEqual([
      { key: 'MISTRAL_API_KEY', value: 'mist-test' },
    ]);
  });

  it('strips JSONC comments and trailing commas', () => {
    const jsonc = '{\n // comment\n "GROQ_API_KEY": "gsk-test",\n}';
    expect(JSON.parse(stripTrailingCommas(stripJsoncComments(jsonc)))).toEqual({
      GROQ_API_KEY: 'gsk-test',
    });
  });

  it('detects current provider prefixes', () => {
    expect(detectPlatform('GOOGLE_')).toBe('google');
    expect(detectPlatform('OLLAMA_CLOUD_')).toBe('ollama');
    expect(detectPlatform('NARAROUTER_')).toBe('nara');
    expect(detectPlatform('AIONLABS_')).toBe('aion');
    expect(detectPlatform('REQUESTY_')).toBe('requesty');
    expect(detectPlatform('NAVYAI_')).toBe('navy');
    expect(detectPlatform('SEALION_')).toBe('sealion');
    expect(detectPlatform('ORCAROUTER_')).toBe('orcarouter');
    expect(detectPlatform('ORCA_')).toBe('orcarouter');
    expect(detectPlatform('UNOROUTER_')).toBe('unorouter');
    expect(detectPlatform('UNO_ROUTER_')).toBe('unorouter');
    expect(detectPlatform('XKIRO_')).toBe('xkiro');
    expect(detectPlatform('MODELSCOPE_')).toBe('modelscope');
    expect(detectPlatform('ANYAPI_')).toBe('anyapi');
    expect(detectPlatform('ANY_API_')).toBe('anyapi');
    expect(detectPlatform('BAI_')).toBe('bai');
    expect(detectPlatform('B_AI_')).toBe('bai');
    expect(detectPlatform('RADEON_')).toBe('radeon');
    expect(detectPlatform('AMD_RADEON_')).toBe('radeon');
    expect(detectPlatform('AMD_TOKENFACTORY_')).toBe('radeon');
    expect(detectPlatform('SAIL_')).toBe('sail');
    expect(detectPlatform('SAIL_RESEARCH_')).toBe('sail');
    expect(detectPlatform('ELECTRONHUB_')).toBe('electronhub');
    expect(detectPlatform('ELECTRON_HUB_')).toBe('electronhub');
    expect(detectPlatform('EXPERIENTIAL_')).toBe('experiential');
    expect(detectPlatform('EXPERIENTIALLABS_')).toBe('experiential');
    expect(detectPlatform('EXPERIENTIAL_LABS_')).toBe('experiential');
    expect(detectPlatform('EXPLABS_')).toBe('experiential');
    expect(detectPlatform('ROUTER9_')).toBe('router9');
    expect(detectPlatform('ROUTER_9_')).toBe('router9');
    expect(detectPlatform('LUCIDITY_')).toBe('lucidity');
    expect(detectPlatform('AIRFORCE_')).toBe('airforce');
    expect(detectPlatform('API_AIRFORCE_')).toBe('airforce');
    expect(detectPlatform('DREAMPROMPTING_')).toBe('dreamprompting');
    expect(detectPlatform('DREAM_PROMPTING_')).toBe('dreamprompting');
    expect(detectPlatform('WATERFALL_')).toBe('waterfall');
    expect(detectPlatform('LOGFARE_')).toBe('logfare');
    expect(detectPlatform('SEPTOR_')).toBe('septor');
    expect(detectPlatform('SEPTORLABS_')).toBe('septor');
    expect(detectPlatform('SEPTOR_LABS_')).toBe('septor');
    expect(detectPlatform('SAMBANOVA_')).toBeNull();
  });

  it('parses Hermes/OpenCode auth.json provider names', () => {
    expect(AUTH_JSON_PROVIDER_MAP['ollama-cloud']).toBe('ollama');
    expect(AUTH_JSON_PROVIDER_MAP['bynara']).toBe('nara');
    expect(AUTH_JSON_PROVIDER_MAP['aion-labs']).toBe('aion');
    expect(AUTH_JSON_PROVIDER_MAP['requesty']).toBe('requesty');
    expect(AUTH_JSON_PROVIDER_MAP['api-navy']).toBe('navy');
    expect(AUTH_JSON_PROVIDER_MAP['sea-lion']).toBe('sealion');
    expect(AUTH_JSON_PROVIDER_MAP['orca-router']).toBe('orcarouter');
    expect(AUTH_JSON_PROVIDER_MAP['uno-router']).toBe('unorouter');
    expect(AUTH_JSON_PROVIDER_MAP['model-scope']).toBe('modelscope');
    expect(AUTH_JSON_PROVIDER_MAP['any-api']).toBe('anyapi');
    expect(AUTH_JSON_PROVIDER_MAP['b-ai']).toBe('bai');
    expect(AUTH_JSON_PROVIDER_MAP['radeon-cloud']).toBe('radeon');
    expect(AUTH_JSON_PROVIDER_MAP['amd-tokenfactory']).toBe('radeon');
    expect(AUTH_JSON_PROVIDER_MAP['sail-research']).toBe('sail');
    expect(AUTH_JSON_PROVIDER_MAP['electron-hub']).toBe('electronhub');
    expect(AUTH_JSON_PROVIDER_MAP['experiential-labs']).toBe('experiential');
    expect(AUTH_JSON_PROVIDER_MAP['explabs']).toBe('experiential');
    expect(AUTH_JSON_PROVIDER_MAP['router9']).toBe('router9');
    expect(AUTH_JSON_PROVIDER_MAP['router-9']).toBe('router9');
    expect(AUTH_JSON_PROVIDER_MAP['septor']).toBe('septor');
    expect(AUTH_JSON_PROVIDER_MAP['septor-labs']).toBe('septor');
    expect(AUTH_JSON_PROVIDER_MAP['septorlabs']).toBe('septor');
    expect(AUTH_JSON_PROVIDER_MAP['lucidity']).toBe('lucidity');
    expect(AUTH_JSON_PROVIDER_MAP['airforce']).toBe('airforce');
    expect(AUTH_JSON_PROVIDER_MAP['api.airforce']).toBe('airforce');
    expect(AUTH_JSON_PROVIDER_MAP['dreamprompting']).toBe('dreamprompting');
    expect(AUTH_JSON_PROVIDER_MAP['dream-prompting']).toBe('dreamprompting');
    expect(AUTH_JSON_PROVIDER_MAP['waterfall']).toBe('waterfall');
    expect(AUTH_JSON_PROVIDER_MAP['logfare']).toBe('logfare');
    const result = parseAuthJson(JSON.stringify({
      credential_pool: {
        gemini: [{ id: '1', label: 'Gemini', auth_type: 'api_key', access_token: 'AIza-test' }],
        github: [{ id: '2', label: 'GitHub', auth_type: 'oauth', access_token: 'gho-test' }],
      },
    }));
    expect(result.keys).toEqual([
      { rawKey: 'Gemini=AIza-test', prefix: 'GOOGLE_', platform: 'google' },
    ]);
    expect(result.skipped[0]).toContain('auth_type is oauth');
  });

  it('keeps unknown but key-like values for preview', () => {
    const result = parseKeysFromFile('ANTHROPIC_API_KEY=sk-ant-test-value\nPORT=3001', 'keys.env');
    expect(result.keys).toEqual([
      { rawKey: 'ANTHROPIC_API_KEY=sk-ant-test-value', prefix: 'ANTHROPIC_', platform: null },
    ]);
    expect(result.skipped).toEqual(['PORT: value does not look like an API key']);
  });

  it.each([['CLOD', 'clod'], ['SPEECHIFY', 'speechify'], ['BLAZE', 'blaze'], ['BLAZEAPI', 'blaze'], ['LUCIDITY', 'lucidity'], ['AIRFORCE', 'airforce'], ['API_AIRFORCE', 'airforce'], ['DREAMPROMPTING', 'dreamprompting'], ['DREAM_PROMPTING', 'dreamprompting'], ['WATERFALL', 'waterfall'], ['LOGFARE', 'logfare']])('imports %s environment keys', (prefix, platform) => {
    const result = parseKeysFromFile(`${prefix}_API_KEY=not-a-real-provider-key`, 'keys.env');
    expect(result.keys).toHaveLength(1);
    expect(result.keys[0].platform).toBe(platform);
  });

  it('filters obvious non-key values', () => {
    expect(looksLikeApiKey('true')).toBe(false);
    expect(looksLikeApiKey('https://example.com')).toBe(false);
    expect(looksLikeApiKey('sk-valid-token')).toBe(true);
  });

  it('parses LibrePool export JSON format', () => {
    const exportJson = JSON.stringify({
      version: 1,
      exportedAt: '2026-07-06T12:00:00Z',
      source: 'librepool',
      keys: [
        { platform: 'google', key: 'AIza-test-key', label: 'Google Key' },
        { platform: 'groq', key: 'gsk-test-key', label: 'Groq Key' },
      ],
    });
    const result = parseExportJson(exportJson);
    expect(result).not.toBeNull();
    expect(result!.keys).toHaveLength(2);
    expect(result!.keys[0]).toEqual({ rawKey: 'Google Key=AIza-test-key', prefix: 'GOOGLE_', platform: 'google', label: 'Google Key' });
    expect(result!.keys[1]).toEqual({ rawKey: 'Groq Key=gsk-test-key', prefix: 'GROQ_', platform: 'groq', label: 'Groq Key' });
    expect(result!.skipped).toHaveLength(0);
  });

  it('returns null for non-export JSON', () => {
    expect(parseExportJson('{"foo":"bar"}')).toBeNull();
    expect(parseExportJson('[1,2,3]')).toBeNull();
    expect(parseExportJson('not json')).toBeNull();
  });

  // The platform now rides along explicitly instead of being re-derived from
  // the generated prefix: 'custom' has no PREFIX_MAP entry, so inference alone
  // silently dropped every custom endpoint on import (#687).
  it('parses CSV format with header', () => {
    const csv = 'platform,key,label\n"google","AIza-test","Google Key"\n"groq","gsk-test","Groq Key"\n';
    expect(parseCsv(csv)).toEqual([
      { key: 'GOOGLE_KEY', value: 'AIza-test', platform: 'google', label: 'Google Key' },
      { key: 'GROQ_KEY', value: 'gsk-test', platform: 'groq', label: 'Groq Key' },
    ]);
  });

  it('parses newlines inside quoted CSV fields', () => {
    const csv = 'platform,key,label,base_url\n"groq","gsk-test","work\nprimary",""\n';
    expect(parseCsv(csv)).toEqual([
      { key: 'GROQ_KEY', value: 'gsk-test', platform: 'groq', label: 'work\nprimary' },
    ]);
  });

  it('parses multiline and normal CSV records with CRLF line endings', () => {
    const csv = 'platform,key,label,base_url\r\n' +
      '"groq","gsk-test","work\r\nprimary",""\r\n' +
      '"google","AIza-test","Google Key",""\r\n';
    expect(parseCsv(csv)).toEqual([
      { key: 'GROQ_KEY', value: 'gsk-test', platform: 'groq', label: 'work\r\nprimary' },
      { key: 'GOOGLE_KEY', value: 'AIza-test', platform: 'google', label: 'Google Key' },
    ]);
  });

  it('parses CSV format without header', () => {
    const csv = 'google,AIza-test,Google Key\n';
    expect(parseCsv(csv)).toEqual([
      { key: 'GOOGLE_KEY', value: 'AIza-test', platform: 'google', label: 'Google Key' },
    ]);
  });

  it('parses the base_url column that makes a custom row importable', () => {
    const csv = 'platform,key,label,base_url\n"custom","sk-local","LM Studio","http://192.168.1.5:1234/v1"\n';
    expect(parseCsv(csv)).toEqual([
      { key: 'CUSTOM_KEY', value: 'sk-local', platform: 'custom', label: 'LM Studio', baseUrl: 'http://192.168.1.5:1234/v1' },
    ]);
  });

  // RFC 4180 quoting: the CSV export quotes every cell and doubles quotes in
  // labels, so a label with a comma or a quote is routine. The old single
  // regex could not represent those lines and silently dropped the whole row.
  it('parses quoted labels containing commas and escaped quotes', () => {
    const csv = 'platform,key,label,base_url\n' +
      '"groq","gsk-abc","work, primary",""\n' +
      '"google","AIza-test","say ""hi""",""\n';
    expect(parseCsv(csv)).toEqual([
      { key: 'GROQ_KEY', value: 'gsk-abc', platform: 'groq', label: 'work, primary' },
      { key: 'GOOGLE_KEY', value: 'AIza-test', platform: 'google', label: 'say "hi"' },
    ]);
  });

  it('strips the formula-guard quote from base_url as well as the label', () => {
    // What GET /api/keys/export?format=csv writes when a custom endpoint's
    // base_url opens with '=' — the importer has to undo the guard on the
    // fourth column too, or the endpoint re-imports as a broken "'=..." URL.
    const csv = 'platform,key,label,base_url\n' +
      '"custom","sk-local","\'=HYPERLINK(""x"")","\'=HYPERLINK(""http://evil"")"\n';
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe('=HYPERLINK("x")');
    expect(rows[0]!.baseUrl).toBe('=HYPERLINK("http://evil")');
  });

  it('round-trips a full export through parseKeysFromFile', () => {
    // Exactly what GET /api/keys/export?format=csv writes for three keys.
    const csv = 'platform,key,label,base_url\n' +
      '"groq","gsk-abc","work, primary",""\n' +
      '"custom","sk-local","say ""hi""","http://192.168.1.5:1234/v1"\n';
    const result = parseKeysFromFile(csv, 'librepool-keys.csv');
    expect(result.skipped).toEqual([]);
    expect(result.keys.map(k => k.platform)).toEqual(['groq', 'custom']);
    expect(result.keys[1]!.baseUrl).toBe('http://192.168.1.5:1234/v1');
    // Labels survive the round trip: rawKey's name half is what the import
    // route stores as the key label, so an export/import cycle used to
    // rename every key to the generated GROQ_KEY / CUSTOM_KEY.
    expect(result.keys[0]!.rawKey).toBe('work, primary=gsk-abc');
    expect(result.keys[1]!.rawKey).toBe('say "hi"=sk-local');
  });

  it('handles export JSON via parseKeysFromFile', () => {
    const exportJson = JSON.stringify({
      version: 1,
      exportedAt: '2026-07-06T12:00:00Z',
      source: 'librepool',
      keys: [
        { platform: 'mistral', key: 'mist-test', label: 'Mistral Key' },
      ],
    });
    const result = parseKeysFromFile(exportJson, 'librepool-keys.json');
    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]).toEqual({ rawKey: 'Mistral Key=mist-test', prefix: 'MISTRAL_', platform: 'mistral', label: 'Mistral Key' });
  });

  it('handles CSV via parseKeysFromFile', () => {
    const csv = 'platform,key,label\n"nvidia","nv-test","Nvidia Key"\n';
    const result = parseKeysFromFile(csv, 'librepool-keys.csv');
    expect(result.keys).toHaveLength(1);
    // The CSV label wins over the generated name, matching the export JSON
    // path above: the import route stores the rawKey name as the label.
    expect(result.keys[0]).toEqual({ rawKey: 'Nvidia Key=nv-test', prefix: 'NVIDIA_', platform: 'nvidia', label: 'Nvidia Key' });
  });
});
