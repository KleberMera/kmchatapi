import type { Repository } from 'typeorm';
import { SessionManagerService } from './session-manager.service.js';
import { WhatsappSession } from './entities/whatsapp-session.entity.js';

describe('SessionManagerService', () => {
  it('sends an optional video with its caption', async () => {
    const service = new SessionManagerService(
      {} as Repository<WhatsappSession>,
    );
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    service['clients'].set('session-1', { sendMessage } as never);
    service['sessionNames'].set('session-1', 'Ventas');
    const logSpy = vi.spyOn(service['logger'], 'log');

    await service.sendVideo('session-1', '593999000001', 'Caption', {
      data: 'Y2xpcA==',
      mimetype: 'video/mp4',
      filename: 'promo.mp4',
      filesize: 4,
    });

    expect(sendMessage).toHaveBeenCalledWith(
      '593999000001@c.us',
      expect.objectContaining({
        mimetype: 'video/mp4',
        data: 'Y2xpcA==',
        filename: 'promo.mp4',
      }),
      { caption: 'Caption' },
    );
    expect(logSpy).toHaveBeenCalledWith(
      'Video enviado desde Ventas [session-1] a 593999000001@c.us',
    );
  });

  it('preserves a WhatsApp LID when sending a message or video', async () => {
    const service = new SessionManagerService(
      {} as Repository<WhatsappSession>,
    );
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    service['clients'].set('session-1', { sendMessage } as never);

    await service.sendMessage('session-1', '123456789@lid', 'Hello');
    await service.sendVideo('session-1', '123456789@lid', 'Caption', {
      data: 'Y2xpcA==',
      mimetype: 'video/mp4',
      filename: 'promo.mp4',
      filesize: 4,
    });

    expect(sendMessage.mock.calls.map(([chatId]) => chatId)).toEqual([
      '123456789@lid',
      '123456789@lid',
    ]);
  });

  it('serializes operations that use the same WhatsApp session', async () => {
    const service = new SessionManagerService(
      {} as Repository<WhatsappSession>,
    );
    let activeSends = 0;
    let maxActiveSends = 0;
    const sendMessage = vi.fn(async () => {
      activeSends++;
      maxActiveSends = Math.max(maxActiveSends, activeSends);
      await new Promise((resolve) => setTimeout(resolve, 0));
      activeSends--;
    });
    service['clients'].set('session-1', { sendMessage } as never);

    await Promise.all([
      service.sendMessage('session-1', '593999000001', 'First'),
      service.sendVideo('session-1', '593999000002', 'Second', {
        data: 'Y2xpcA==',
        mimetype: 'video/mp4',
        filename: 'promo.mp4',
        filesize: 4,
      }),
    ]);

    expect(maxActiveSends).toBe(1);
  });

  it('destroys managed browsers during application shutdown', async () => {
    const service = new SessionManagerService(
      {} as Repository<WhatsappSession>,
    );
    const destroy = vi.fn().mockResolvedValue(undefined);
    const cancelInitialization = vi.fn();
    service['managedClients'].set(
      'session-1',
      {
        client: { destroy },
        initialization: Promise.resolve(),
        cancelInitialization,
        authStrategy: {},
      } as never,
    );
    service['clients'].set('session-1', {} as never);

    await service.onModuleDestroy();

    expect(cancelInitialization).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(service['clients'].has('session-1')).toBe(false);
    expect(service['managedClients'].has('session-1')).toBe(false);
  });

  it('includes the session name when logging sent messages', async () => {
    const service = new SessionManagerService(
      {} as Repository<WhatsappSession>,
    );
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    service['clients'].set('session-1', { sendMessage } as never);
    service['sessionNames'].set('session-1', 'Ventas');
    const logSpy = vi.spyOn(service['logger'], 'log');

    await service.sendMessage('session-1', '593999000001', 'Hola');

    expect(logSpy).toHaveBeenCalledWith(
      'Mensaje enviado desde Ventas [session-1] a 593999000001@c.us',
    );
  });

  it('closes and removes a session that is still waiting for its QR', async () => {
    const sessionRepo = {
      delete: vi.fn().mockResolvedValue({ affected: 1 }),
    } as unknown as Repository<WhatsappSession>;
    const service = new SessionManagerService(sessionRepo);
    const destroy = vi.fn().mockResolvedValue(undefined);
    const logout = vi.fn().mockResolvedValue(undefined);
    const cancelInitialization = vi.fn();

    service['managedClients'].set(
      'session-1',
      {
        client: { destroy },
        authStrategy: { logout },
        initialization: Promise.resolve(),
        cancelInitialization,
      } as never,
    );
    service['clients'].set('session-1', {} as never);
    service['pendingQrs'].set('session-1', 'pending-qr');

    await service.deleteSession('session-1');

    expect(cancelInitialization).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(logout).toHaveBeenCalledOnce();
    expect(service['clients'].has('session-1')).toBe(false);
    expect(service.getQr('session-1')).toBeNull();
    expect(sessionRepo.delete).toHaveBeenCalledWith({
      sessionId: 'session-1',
    });
  });
});
