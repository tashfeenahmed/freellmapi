import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runTranscription } from '../../services/media.js';
import { keylessPlatformsInCatalog, applyKeylessDefaults } from '../../services/keyless-defaults.js';

beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });
const clip = { file: Buffer.from('audio'), filename: 'test.wav', mimeType: 'audio/wav', responseFormat: 'json', language: 'en' };
function setup(platform: string, model: string, credential: string) {
  const db = getDb(), e = encrypt(credential);
  db.prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES (?,'test',?,?,?,'unknown',1)").run(platform,e.encrypted,e.iv,e.authTag);
  db.prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES (?,?,?,'transcription',1,1)").run(platform,model,model);
}
it('offers anonymous STT.ai on request without automatically sending audio from new installs', () => {
  const catalog = { transcriptionModels: [{ platform: 'sttai', enabled: true }] };
  expect(keylessPlatformsInCatalog(catalog)).toContain('sttai');
  expect(applyKeylessDefaults(catalog)).not.toContain('sttai');
});
it.each([['small','no-key'],['medium','example'],['large-v3-turbo','example']])('sends one multipart request for %s and pins the returned identity',async(model,key)=>{
  setup('sttai',model,key);
  const f=vi.spyOn(global,'fetch').mockResolvedValue(Response.json({result:{model_used:model,text:'The blue train.'}}));
  expect(await runTranscription(model,clip)).toMatchObject({platform:'sttai',modelId:model,text:'The blue train.'});
  const [url,init]=f.mock.calls[0]; expect(url).toBe('https://api.stt.ai/v1/transcribe');
  expect(new Headers(init?.headers).get('authorization')).toBe(key==='no-key'?null:'Bearer '+key);
  expect(init?.redirect).toBe('error'); const form=init?.body as FormData;
  expect(form.get('model')).toBe(model);expect(form.get('language')).toBe('en');expect(form.get('file')).toBeTruthy();
});
it.each([['gpt-transcribe','openai'],['gemini-3.5-transcribe','gemini']])('uses Puter’s native %s driver with the real audio bytes',async(model,provider)=>{
  setup('puter',model,'token');const f=vi.spyOn(global,'fetch').mockResolvedValue(Response.json({result:{...(provider==='gemini'?{model}:{}),text:'train'}}));
  expect(await runTranscription(model,clip)).toMatchObject({platform:'puter',modelId:model,text:'train'});
  const [url,init]=f.mock.calls[0];expect(url).toBe('https://api.puter.com/drivers/call');expect(init?.redirect).toBe('error');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token');
  expect(JSON.parse(String(init?.body))).toEqual({interface:'puter-speech2txt',driver:'ai-speech2txt',method:'transcribe',args:{model,provider,language:'en',file:'data:audio/wav;base64,'+clip.file.toString('base64'),response_format:'json',test_mode:false}});
});
it.each([['sttai','small',{model:'medium',text:'wrong'}],['sttai','small',{text:'no id'}],['puter','gemini-3.5-transcribe',{text:'no id'}],['puter','gpt-transcribe',{model:'fallback',text:'wrong'}],['puter','gpt-transcribe',{error:'failure',text:'not a transcript'}]])('rejects invalid %s response',async(p,m,j)=>{
  setup(String(p),String(m),'token');vi.spyOn(global,'fetch').mockResolvedValue(Response.json(j));await expect(runTranscription(String(m),clip)).rejects.toThrow();
});
it.each([['sttai','large-v3'],['puter','unverified']])('rejects unapproved %s models before uploading',async(p,m)=>{
  setup(p,m,'token');const f=vi.spyOn(global,'fetch');await expect(runTranscription(m,clip)).rejects.toThrow();expect(f).not.toHaveBeenCalled();
});
