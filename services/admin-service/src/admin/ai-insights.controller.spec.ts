import { ForbiddenException } from '@nestjs/common';
import { AiInsightsController } from './ai-insights.controller';

describe('AiInsightsController access', () => {
  const ai = { ask: jest.fn(), dailySummary: jest.fn(), replyDraft: jest.fn() };
  const controller = new AiInsightsController(ai as never);
  const req = (role: string) => ({ user: { role, managedCity: 'Beni' } }) as never;
  beforeEach(() => jest.clearAllMocks());

  it.each(['ADMIN', 'FINANCE', 'CITY_ADMIN', 'SUPPORT', 'CONTENT'])('refuse %s', (role) => {
    expect(() => controller.ask(req(role), { question: 'Combien de courses ?' })).toThrow(ForbiddenException);
    expect(() => controller.dailySummary(req(role))).toThrow(ForbiddenException);
    expect(ai.ask).not.toHaveBeenCalled();
    expect(ai.dailySummary).not.toHaveBeenCalled();
  });

  it('laisse passer le super administrateur', () => {
    controller.ask(req('SUPER_ADMIN'), { question: 'Combien de courses ?' });
    controller.dailySummary(req('SUPER_ADMIN'));
    expect(ai.ask).toHaveBeenCalledTimes(1);
    expect(ai.dailySummary).toHaveBeenCalledTimes(1);
  });

  it('garde le brouillon de réponse aux litiges pour le support', () => {
    controller.replyDraft({ message: 'x' });
    expect(ai.replyDraft).toHaveBeenCalled();
  });
});
