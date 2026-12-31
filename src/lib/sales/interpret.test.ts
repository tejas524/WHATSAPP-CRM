import { describe, expect, it, vi } from 'vitest';
import type { AiConfig, ChatMessage } from '@/lib/ai/types';

const h = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock('@/lib/ai/generate', () => ({ generateProviderText: h.generate }));

import { interpretSalesTurn, parseSalesInterpretation } from './interpret';

const fields = new Set(['budget']);
const messages = new Map<string, ChatMessage>([
  ['agent-message', { role: 'assistant', content: 'Perhaps 600?' }],
  ['customer-message', { role: 'user', content: 'I can spend 500.' }],
]);
const modelOutput = {
  reply: 'A representative can help.',
  handoff: true,
  facts: [
    {
      fieldId: 'budget',
      value: '500',
      messageId: 'customer-message',
      quote: 'I can spend 500.',
    },
  ],
  intent: 'interested',
  objections: [],
  nextAction: 'Discuss available options',
  request: 'callback',
};

describe('sales interpretation', () => {
  it('accepts bounded, customer-cited recommendations only', () => {
    expect(
      parseSalesInterpretation(JSON.stringify(modelOutput), fields, messages)
    ).toMatchObject({
      handoff: true,
      request: 'callback',
      facts: [
        {
          fieldId: 'budget',
          value: '500',
          evidence: {
            messageId: 'customer-message',
            quote: 'I can spend 500.',
          },
        },
      ],
    });
  });

  it('keeps callback evidence only when the latest customer message contains the exact quote', () => {
    const quote = 'Please call me tomorrow.';
    const callbackMessages = new Map<string, ChatMessage>([
      ...messages, ['callback-message', { role: 'user', content: quote }],
    ]);
    const output = JSON.stringify({ ...modelOutput, callbackQuote: quote });
    expect(parseSalesInterpretation(output, fields, callbackMessages, 'callback-message')?.callbackQuote).toBe(quote);
    expect(parseSalesInterpretation(output, fields, callbackMessages, 'customer-message')?.callbackQuote).toBeUndefined();
    expect(parseSalesInterpretation(output, fields, callbackMessages, 'agent-message')?.callbackQuote).toBeUndefined();
  });

  it.each([
    { facts: [{ ...modelOutput.facts[0], fieldId: 'unconfigured' }] },
    { facts: [{ ...modelOutput.facts[0], messageId: 'another-conversation' }] },
    {
      facts: [
        {
          ...modelOutput.facts[0],
          messageId: 'agent-message',
          quote: 'Perhaps 600?',
        },
      ],
    },
    { facts: [{ ...modelOutput.facts[0], quote: 'I can spend 900.' }] },
    { facts: [{ ...modelOutput.facts[0], value: '900' }] },
    { facts: [...modelOutput.facts, ...modelOutput.facts] },
    { intent: 'admin' },
    { request: 'send_whatsapp' },
    { accountId: 'foreign' },
  ])('rejects invalid model data %j', (change) => {
    expect(
      parseSalesInterpretation(
        JSON.stringify({ ...modelOutput, ...change }),
        fields,
        messages
      )
    ).toBeNull();
  });

  it('uses one shared provider call and preserves usage if output cannot be parsed', async () => {
    const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
    h.generate.mockResolvedValue({ text: 'invalid JSON', usage });
    const config = {
      provider: 'openai_compatible',
      model: 'configured-model',
      apiKey: 'fake',
      baseUrl: 'https://example.test',
      systemPrompt: 'Behaviour',
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 3,
      handoffAgentId: null,
      embeddingsApiKey: null,
    } satisfies AiConfig;
    expect(
      await interpretSalesTurn({
        config,
        knowledge: ['Relevant knowledge excerpt'],
        summary: 'Previous turn summary',
        handoffConditions: ['A customer requests an account manager'],
        fields: [{ id: 'budget', name: 'Budget' }],
        messages: Array.from(messages, ([id, message]) => ({ id, ...message })),
      })
    ).toEqual({ interpretation: null, usage });
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        systemPrompt: expect.stringMatching(
          /Behaviour[\s\S]*Relevant knowledge excerpt[\s\S]*account manager[\s\S]*Previous turn summary/
        ),
      })
    );
  });
});
