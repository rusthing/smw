import { describe, expect, it } from 'vitest';
import { instanceQueryParams, parseJsonObjectInput } from './instanceQueryModel';

describe('instance query model', () => {
  it('keeps large IDs as exact strings and omits empty filters', () => {
    const params = instanceQueryParams({
      app_code: 'demo',
      instance_id: ' 4244410656298979328,4244410656298979329 ',
      definition_version_id: '4244410656298970001',
      operator_id: '0',
      parent_instance_id: '',
      root_only: false,
      status: 1,
    }, 20, 40);
    expect(params.get('instance_id')).toBe('4244410656298979328,4244410656298979329');
    expect(params.get('definition_version_id')).toBe('4244410656298970001');
    expect(params.get('operator_id')).toBe('0');
    expect(params.get('root_only')).toBe('false');
    expect(params.get('status')).toBe('1');
    expect(params.has('parent_instance_id')).toBe(false);
    expect(params.get('limit')).toBe('20');
    expect(params.get('offset')).toBe('40');
  });

  it('parses optional JSON objects and rejects arrays or malformed text', () => {
    expect(parseJsonObjectInput({ text: ' ', label: '变量' })).toEqual({});
    expect(parseJsonObjectInput({ text: '{"amount":1}', label: '载荷' })).toEqual({ amount: 1 });
    expect(() => parseJsonObjectInput({ text: '[]', label: '变量' })).toThrow('必须是 JSON 对象');
    expect(() => parseJsonObjectInput({ text: '{bad', label: '载荷' })).toThrow('不是合法 JSON');
  });
});
