import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import axios from 'axios';
import { OpenAIService } from './openai.service';

const ok = (content = '{"ok":true}') => ({ data: { choices: [{ message: { content } }] } });
const httpError = (status: number, error: Record<string, unknown> = {}, headers = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { error }, headers } });

describe('OpenAIService', () => {
  let post: any;
  const create = (env: Record<string, string> = {}) => {
    const service = new OpenAIService({ get: (key: string) => ({ OPENAI_API_KEY: 'test-key', ...env })[key] } as any);
    (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    (service as any).delay = jest.fn(async () => undefined);
    return service as any;
  };
  const body = (call: number) => post.mock.calls[call][1];

  beforeEach(() => { post = jest.spyOn(axios, 'post'); });
  afterEach(() => { jest.restoreAllMocks(); });

  it('uses gpt-6-luna by default and OPENAI_MODEL when set', async () => {
    post.mockResolvedValue(ok());
    await create().completeJson('system', 'user');
    await create({ OPENAI_MODEL: 'another-model' }).completeJson('system', 'user');
    expect(body(0).model).toBe('gpt-6-luna');
    expect(body(1).model).toBe('another-model');
  });

  it('asks the stronger model for a second opinion, with its own settings', async () => {
    post.mockResolvedValue(ok());
    const service = create();
    await service.completeJson('system', 'user');
    await service.completeJson('system', 'user', 200, 4000, { secondOpinion: true });
    expect([body(0).model, body(1).model]).toEqual(['gpt-6-luna', 'gpt-6.1-terra']);
    expect(body(1).reasoning_effort).toBe('none');

    const other = create({ OPENAI_MODEL_DOUTE: 'strong-model', OPENAI_REASONING_EFFORT_DOUTE: 'low' });
    await other.completeJson('system', 'user', 200, 4000, { secondOpinion: true });
    expect(body(2)).toMatchObject({ model: 'strong-model', reasoning_effort: 'low' });
  });

  it('learns the refused parameters of each model separately', async () => {
    post.mockRejectedValueOnce(httpError(400, { param: 'temperature' })).mockResolvedValue(ok());
    const service = create();
    await service.completeJson('system', 'user', 200, 4000, { secondOpinion: true });
    await service.completeJson('system', 'user');
    expect(body(1)).not.toHaveProperty('temperature');
    expect(body(2)).toHaveProperty('temperature');
  });

  it('can do without the second opinion', () => {
    expect(create().hasSecondOpinion()).toBe(true);
    expect(create({ OPENAI_MODEL_DOUTE: 'off' }).hasSecondOpinion()).toBe(false);
  });

  it('never cuts the system message, which carries the part list', async () => {
    post.mockResolvedValue(ok());
    const list = 'x'.repeat(30_000);
    await create().completeJson(list, 'y'.repeat(9_000));
    expect(body(0).messages[0].content).toHaveLength(30_000);
    expect(body(0).messages[1].content).toHaveLength(4_000);
  });

  it('waits the requested time after a 429, then tries again', async () => {
    post.mockRejectedValueOnce(httpError(429, {}, { 'retry-after': '3' })).mockResolvedValue(ok());
    const service = create();
    await expect(service.completeJson('system', 'user', 200, 4000, { retryOnFailure: false })).resolves.toBe('{"ok":true}');
    expect(service.delay).toHaveBeenCalledWith(3000);
    expect(service.logger.warn).toHaveBeenCalledWith(expect.stringContaining('OpenAI 429'));
  });

  it('reads the delay written in the 429 message', async () => {
    post.mockRejectedValueOnce(httpError(429, { message: 'Please try again in 1.5s.' })).mockResolvedValue(ok());
    const service = create();
    await service.completeJson('system', 'user');
    expect(service.delay).toHaveBeenCalledWith(1600);
  });

  it('gives up on a persistent 429 and does not wait for an exhausted quota', async () => {
    post.mockRejectedValue(httpError(429, {}, { 'retry-after': '1' }));
    await expect(create().completeJson('system', 'user', 200, 4000, { retryOnFailure: false })).rejects.toThrow('429');
    expect(post).toHaveBeenCalledTimes(5);

    post.mockClear();
    post.mockRejectedValue(httpError(429, { code: 'insufficient_quota' }));
    const service = create();
    await expect(service.completeJson('system', 'user', 200, 4000, { retryOnFailure: false })).rejects.toThrow('429');
    expect(service.delay).not.toHaveBeenCalled();
  });

  it('learns the parameters refused by the model and keeps them out of later calls', async () => {
    post
      .mockRejectedValueOnce(httpError(400, { param: 'max_tokens' }))
      .mockRejectedValueOnce(httpError(400, { param: 'temperature' }))
      .mockRejectedValueOnce(httpError(400, { param: 'response_format' }))
      .mockResolvedValue(ok());
    const service = create();
    await service.completeJson('system', 'user', 200, 4000, { schema: { type: 'object' } });
    await service.completeJson('system', 'other', 200, 4000, { schema: { type: 'object' } });
    expect(body(0).response_format.type).toBe('json_schema');
    expect(post).toHaveBeenCalledTimes(5);
    for (const call of [3, 4]) {
      expect(body(call)).not.toHaveProperty('temperature');
      expect(body(call)).not.toHaveProperty('max_tokens');
      expect(body(call).max_completion_tokens).toBeGreaterThan(200);
      expect(body(call).response_format).toEqual({ type: 'json_object' });
    }
  });

  it('repeats every simultaneous request refused for the same parameter', async () => {
    post.mockImplementation(async (_url: string, sent: any) => {
      if ('max_tokens' in sent) throw httpError(400, { param: 'max_tokens' });
      return ok();
    });
    const service = create();
    const answers = await Promise.all(['a', 'b', 'c'].map((user) => service.completeJson('system', user, 200, 4000, { retryOnFailure: false })));
    expect(answers).toHaveLength(3);
  });

  it('sends "none" with the default model, and OPENAI_REASONING_EFFORT when it is set', async () => {
    post.mockResolvedValue(ok());
    await create().completeJson('system', 'user');
    await create({ OPENAI_REASONING_EFFORT: 'low' }).completeJson('system', 'user');
    expect(body(0).reasoning_effort).toBe('none');
    expect(body(1).reasoning_effort).toBe('low');
  });

  it('goes back to gpt-4o-mini by changing OPENAI_MODEL alone', async () => {
    post.mockResolvedValue(ok());
    await create({ OPENAI_MODEL: 'gpt-4o-mini' }).completeJson('system', 'user');
    expect(body(0).model).toBe('gpt-4o-mini');
    expect(body(0)).not.toHaveProperty('reasoning_effort');
  });

  it('does not repeat a request refused for another reason', async () => {
    post.mockRejectedValue(httpError(400, { param: 'messages' }));
    await expect(create().completeJson('system', 'user')).rejects.toThrow('400');
    expect(post).toHaveBeenCalledTimes(1);
  });
});
