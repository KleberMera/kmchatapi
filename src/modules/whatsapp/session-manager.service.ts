import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import * as whatsappWeb from 'whatsapp-web.js';
import * as qrcode from 'qrcode-terminal';
import { WhatsappSession } from './entities/whatsapp-session.entity.js';
import { SESSION_STATUS } from '../../common/constants/status.constants.js';

// whatsapp-web.js es CommonJS. Al importarlo como namespace en ESM,
// las clases pueden estar en el nivel superior o dentro de .default.
const wwjs = (whatsappWeb as any).default ?? whatsappWeb;
const { Client, LocalAuth, MessageMedia } = wwjs;

// Tipos tomados del namespace para no usar el valor desestructurado como tipo
type WAClient = whatsappWeb.Client;
type WAState = whatsappWeb.WAState;

type ManagedClient = {
  client: WAClient;
  authStrategy: whatsappWeb.AuthStrategy;
  initialization: Promise<void>;
  cancelInitialization: () => void;
};

function isResourceBusy(error: unknown): boolean {
  if (error instanceof Error && error.message.includes('EBUSY')) {
    return true;
  }

  return typeof error === 'string' && error.includes('EBUSY');
}

@Injectable()
export class SessionManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionManagerService.name);

  // Mapa en memoria: sessionId (de la BD) -> instancia del Client activo
  private clients = new Map<string, WAClient>();

  private managedClients = new Map<string, ManagedClient>();

  private sessionOperationQueues = new Map<string, Promise<void>>();

  private deletedSessions = new Set<string>();

  private sessionNames = new Map<string, string>();

  // Mapa para guardar los QRs pendientes mientras el cliente no está listo
  private pendingQrs = new Map<string, string>();

  private shuttingDown = false;

  // Inyectamos el repositorio de WhatsappSession para persistir metadatos
  constructor(
    @InjectRepository(WhatsappSession)
    private sessionRepo: Repository<WhatsappSession>,
  ) {}

  // Al arrancar la app, restauramos las sesiones que estaban activas en la BD.
  // LocalAuth cargará las credenciales del disco y el cliente se reconectará
  // sin pedir QR de nuevo (siempre que la sesión no haya expirado).
  async onModuleInit() {
    const activeSessions = await this.sessionRepo.find({
      where: { status: SESSION_STATUS.READY },
    });

    for (const session of activeSessions) {
      if (session.name) this.sessionNames.set(session.sessionId, session.name);
      this.logger.log(`Restaurando sesión: ${session.sessionId}`);
      this.initializeClient(session.sessionId, session.userId).catch((err) =>
        this.logger.error(
          `Error restaurando ${session.sessionId}: ${err.message}`,
        ),
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all(this.sessionOperationQueues.values());

    await Promise.all(
      [...this.managedClients.entries()].map(
        async ([sessionId, managedClient]) => {
          managedClient.cancelInitialization();
          try {
            await managedClient.client.destroy();
          } catch (error: unknown) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.logger.warn(
              `No se pudo cerrar el navegador de ${sessionId} durante el apagado: ${message}`,
            );
          } finally {
            if (this.managedClients.get(sessionId) === managedClient) {
              this.managedClients.delete(sessionId);
            }
          }
        },
      ),
    );
    this.clients.clear();
    this.pendingQrs.clear();
  }

  // Crea una nueva sesión de WhatsApp para un usuario.
  // Genera un sessionId seguro, lo guarda en BD y arranca el cliente.
  async createSession(userId: string, name: string): Promise<WhatsappSession> {
    const sessionName = name?.trim();
    if (!sessionName) {
      throw new BadRequestException('El nombre de la sesión es obligatorio');
    }

    // Generamos un ID único y seguro para LocalAuth.
    // Solo usamos caracteres alfanuméricos para evitar problemas con rutas.
    const sessionId = `session-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;

    // Guardamos el registro en la BD primero, con estado Pending
    const session = this.sessionRepo.create({
      sessionId,
      name: sessionName,
      userId,
      status: SESSION_STATUS.PENDING,
    });
    await this.sessionRepo.save(session);
    this.sessionNames.set(sessionId, sessionName);

    // Arrancamos el cliente de WhatsApp en segundo plano.
    // Si falla, el estado en BD se actualizará a Failed por el evento auth_failure.
    this.initializeClient(sessionId, userId).catch((err) =>
      this.logger.error(`Error creando sesión ${sessionId}: ${err.message}`),
    );

    return session;
  }

  // Lógica central: crear el Client y enganchar los eventos.
  // Se llama tanto al crear una sesión nueva como al restaurar una existente.
  private async initializeClient(
    sessionId: string,
    userId: string,
  ): Promise<void> {
    // Si ya existe un cliente activo para este sessionId, no hacemos nada.
    // Esto evita crear dos navegadores apuntando a la misma sesión.
    if (
      this.clients.has(sessionId) ||
      this.managedClients.has(sessionId) ||
      this.deletedSessions.has(sessionId)
    ) {
      return;
    }

    // Devolvemos una Promise que se resolverá cuando el cliente esté 'ready'
    // y se rechazará si falla la autenticación o se desconecta durante el arranque.
    // Así, onModuleInit puede esperar realmente a que una sesión termine
    // antes de pasar a la siguiente (serialización).
    return new Promise((resolve, reject) => {
      const authStrategy = new LocalAuth({
        clientId: sessionId,
        rmMaxRetries: 10,
      });
      const logoutAuth = authStrategy.logout.bind(authStrategy);
      authStrategy.logout = async () => {
        try {
          await logoutAuth();
        } catch (error) {
          if (!isResourceBusy(error)) {
            throw error;
          }

          await new Promise((resolve) => setTimeout(resolve, 500));
          try {
            await logoutAuth();
          } catch (retryError) {
            if (!isResourceBusy(retryError)) {
              throw retryError;
            }

            this.logger.warn(
              `No se pudo borrar todavía el perfil de ${sessionId}: Chromium mantiene archivos bloqueados`,
            );
          }
        }
      };

      const client = new Client({
        // LocalAuth aísla las credenciales en una carpeta distinta por clientId.
        // La carpeta resultante será .wwebjs_auth/session-{sessionId}
        authStrategy,
        puppeteer: {
          headless: true,
          // webVersionCache: {
          //   type: 'remote',
          //   // 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.3000.1048354754-alpha.html',
          //   remotePath:
          //     'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.3000.1055549427-alpha.html',
          //   //       // 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/2.3000.1048354754-alpha.html',
          // },
          // Flags necesarios en Linux/servidores sin entorno gráfico o como root
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--no-zygote',
          ],
          // Timeout más largo (60s) para dar margen a WhatsApp Web a cargar.
          // El valor por defecto de 30s a veces no es suficiente en la primera ejecución.
          //timeout: 60000,
        },
      });

      const managedClient: ManagedClient = {
        client,
        authStrategy,
        initialization: Promise.resolve(),
        cancelInitialization: () => undefined,
      };
      this.managedClients.set(sessionId, managedClient);

      // Bandera para evitar rechazar la promesa dos veces si se disparan
      // varios eventos de error durante la inicialización.
      let settled = false;
      managedClient.cancelInitialization = () => {
        if (settled) return;
        settled = true;
        reject(new Error(`Inicialización cancelada para ${sessionId}`));
      };

      // Evento QR: se dispara cuando WhatsApp genera un nuevo código QR.
      // Guardamos el QR en el mapa y lo imprimimos en consola.
      client.on('qr', (qr: string) => {
        if (this.deletedSessions.has(sessionId)) return;
        this.pendingQrs.set(sessionId, qr);
        this.logger.log(`QR generado para sesión ${sessionId}`);
        qrcode.generate(qr, { small: true });
      });

      // Evento ready: el cliente terminó de autenticarse y está listo.
      // Actualizamos la BD con el número de teléfono y el estado Ready,
      // y resolvemos la promesa para que onModuleInit pueda continuar.
      client.on('ready', async () => {
        if (this.deletedSessions.has(sessionId)) return;
        // Evitamos resolver dos veces si por alguna razón el evento se repite
        if (settled) return;
        settled = true;

        // Limpiamos el QR pendiente (ya no hace falta)
        this.pendingQrs.delete(sessionId);

        // Registramos el cliente en el mapa de clientes activos
        this.clients.set(sessionId, client);

        // Obtenemos la info del usuario de WhatsApp para guardar el número.
        // client.info.wid.user contiene el número sin el sufijo @c.us
        const info = client.info;
        await this.sessionRepo.update(
          { sessionId },
          { status: SESSION_STATUS.READY, phoneNumber: info.wid.user },
        );

        this.logger.log(`✅ Sesión ${sessionId} lista (${info.wid.user})`);

        // Resolvemos la promesa: la inicialización terminó con éxito
        resolve();
      });

      // Evento authenticated: las credenciales fueron aceptadas.
      // Es informativo, no cambia el estado de la promesa.
      client.on('authenticated', () => {
        this.logger.log(
          `Sesión ${sessionId} autenticada, esperando 'ready'...`,
        );
      });

      // Evento auth_failure: la autenticación falló (QR inválido, sesión corrupta).
      // Marcamos la sesión como Failed en BD y rechazamos la promesa.
      client.on('auth_failure', async (msg: string) => {
        if (this.deletedSessions.has(sessionId)) return;
        if (settled) return;
        settled = true;

        this.pendingQrs.delete(sessionId);
        await this.sessionRepo.update(
          { sessionId },
          { status: SESSION_STATUS.FAILED },
        );
        this.logger.error(`Fallo de autenticación en ${sessionId}: ${msg}`);

        // Rechazamos con un Error para que onModuleInit lo capture
        reject(new Error(`Auth failure en ${sessionId}: ${msg}`));
      });

      // Evento disconnected: el cliente se desconectó.
      // Si ocurre durante la inicialización (el cliente aún no está en el mapa),
      // rechazamos la promesa. Si ocurre después (ya estaba listo), solo
      // actualizamos el estado en BD y limpiamos el mapa.
      let disconnectHandled = false;
      client.on('disconnected', async (reason: WAState | 'LOGOUT') => {
        if (disconnectHandled) return;
        disconnectHandled = true;

        this.clients.delete(sessionId);
        this.pendingQrs.delete(sessionId);
        if (this.shuttingDown || this.deletedSessions.has(sessionId)) return;

        void (async () => {
          if (reason !== 'LOGOUT') {
            // whatsapp-web.js ya inicia destroy() tras emitir este evento.
            await new Promise((resolve) => setTimeout(resolve, 100));
            await authStrategy.logout();
          }

          await this.sessionRepo.update(
            { sessionId },
            { status: SESSION_STATUS.DISCONNECTED },
          );
          this.logger.warn(`Sesión ${sessionId} desconectada: ${reason}`);
          if (this.managedClients.get(sessionId)?.client === client) {
            this.managedClients.delete(sessionId);
          }

          // Solo rechazamos si aún no se había resuelto (estaba inicializando)
          if (!settled) {
            settled = true;
            reject(
              new Error(`Disconnected durante init en ${sessionId}: ${reason}`),
            );
          }
        })().catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          const stack = error instanceof Error ? error.stack : undefined;
          this.logger.error(
            `Error procesando desconexión de ${sessionId}: ${message}`,
            stack,
          );
        });
      });

      // initialize() arranca Puppeteer y comienza a emitir eventos.
      // Si falla el arranque (por ejemplo, Chrome no encontrado), rechazamos.
      managedClient.initialization = client.initialize();
      managedClient.initialization.catch((err: unknown) => {
        if (this.deletedSessions.has(sessionId)) return;
        if (!settled) {
          settled = true;
          reject(err);
        }
        void Promise.resolve()
          .then(() => client.destroy())
          .catch((cleanupError: unknown) => {
            const message =
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError);
            this.logger.warn(
              `No se pudo cerrar el navegador de ${sessionId}: ${message}`,
            );
          })
          .finally(() => {
            if (this.managedClients.get(sessionId) === managedClient) {
              this.managedClients.delete(sessionId);
            }
          });
      });
    });
  }

  // Devuelve el estado de una sesión consultando primero la BD.
  // Si la sesión no existe, lanza NotFoundException (404).
  async getSessionStatus(
    sessionId: string,
  ): Promise<{ status: string; hasQr: boolean }> {
    const session = await this.sessionRepo.findOne({ where: { sessionId } });
    if (!session) {
      throw new NotFoundException(`Sesión ${sessionId} no encontrada`);
    }
    return {
      status: session.status,
      hasQr: this.pendingQrs.has(sessionId),
    };
  }

  async getSessionDetails(
    sessionIds: string[],
  ): Promise<Map<string, { phoneNumber: string | null; name: string | null }>> {
    const sessions = await this.sessionRepo.find({
      where: { sessionId: In(sessionIds) },
      select: { sessionId: true, phoneNumber: true, name: true },
    });

    return new Map(
      sessions.map(
        ({
          sessionId,
          phoneNumber,
          name,
        }): [string, { phoneNumber: string | null; name: string | null }] => [
          sessionId,
          { phoneNumber: phoneNumber ?? null, name: name ?? null },
        ],
      ),
    );
  }

  // Devuelve el QR pendiente de una sesión (o null si no hay).
  // El controlador lo usa para renderizar el QR como imagen.
  getQr(sessionId: string): string | null {
    if (this.deletedSessions.has(sessionId)) return null;
    return this.pendingQrs.get(sessionId) ?? null;
  }

  // Envía un mensaje usando el cliente correspondiente a la sesión.
  // Si la sesión no está activa en memoria, lanza un error.
  async sendMessage(
    sessionId: string,
    phone: string,
    message: string,
  ): Promise<void> {
    const chatId = this.toChatId(phone);

    await this.withSessionOperation(sessionId, async () => {
      const client = this.clients.get(sessionId);
      if (!client) {
        throw new Error(`La sesión ${sessionId} no está conectada o no existe`);
      }

      await client.sendMessage(chatId, message);
    });
    this.logger.log(
      `Mensaje enviado desde ${this.getSessionLabel(sessionId)} a ${chatId}`,
    );
  }

  async sendVideo(
    sessionId: string,
    phone: string,
    message: string,
    video: {
      data: string;
      mimetype: string;
      filename: string;
      filesize: number;
    },
  ): Promise<void> {
    const media = new MessageMedia(
      video.mimetype,
      video.data,
      video.filename,
      video.filesize,
    );
    const chatId = this.toChatId(phone);

    await this.withSessionOperation(sessionId, async () => {
      const client = this.clients.get(sessionId);
      if (!client) {
        throw new Error(`La sesión ${sessionId} no está conectada o no existe`);
      }

      await client.sendMessage(chatId, media, { caption: message });
    });
    this.logger.log(
      `Video enviado desde ${this.getSessionLabel(sessionId)} a ${chatId}`,
    );
  }

  private getSessionLabel(sessionId: string): string {
    const name = this.sessionNames.get(sessionId);
    return name ? `${name} [${sessionId}]` : sessionId;
  }

  private toChatId(recipient: string): string {
    if (/^\d+@(c\.us|lid)$/.test(recipient)) return recipient;

    const digits = recipient.replace(/\D/g, '');
    if (!digits) throw new Error('Número inválido');
    return `${digits}@c.us`;
  }

  private async withSessionOperation<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.shuttingDown) {
      throw new Error('La aplicación está cerrando; no se aceptan operaciones');
    }

    const previous =
      this.sessionOperationQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(() => current);
    this.sessionOperationQueues.set(sessionId, queued);

    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionOperationQueues.get(sessionId) === queued) {
        this.sessionOperationQueues.delete(sessionId);
      }
    }
  }

  // Elimina una sesión: cierra el cliente, borra la carpeta de auth y el registro en BD.
  async deleteSession(sessionId: string): Promise<void> {
    this.deletedSessions.add(sessionId);
    this.clients.delete(sessionId);
    this.pendingQrs.delete(sessionId);
    this.sessionNames.delete(sessionId);

    const managedClient = this.managedClients.get(sessionId);
    if (managedClient) {
      managedClient.cancelInitialization();
      try {
        await managedClient.client.destroy();
      } catch (error) {
        this.logger.error(`Error cerrando cliente ${sessionId}: ${error}`);
      }

      await managedClient.initialization.catch(() => undefined);

      try {
        await managedClient.client.destroy();
        await managedClient.authStrategy.logout();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : undefined;
        this.logger.error(
          `Error eliminando cliente y credenciales ${sessionId}: ${message}`,
          stack,
        );
      }
      this.managedClients.delete(sessionId);
    }

    await this.sessionRepo.delete({ sessionId });
  }

  // Devuelve todas las sesiones de WhatsApp que pertenecen a un usuario.
  // Consulta la BD por userId y devuelve la lista (puede estar vacía).
  async findSessionsByUserId(userId: string) {
    const sessions = await this.sessionRepo.find({
      where: { userId },
      order: { id: 'DESC' },
    });

    for (const session of sessions) {
      if (session.name) this.sessionNames.set(session.sessionId, session.name);
    }

    // Añadimos un campo calculado 'isActive' que indica si el cliente
    // está corriendo en memoria en este momento.
    return sessions.map((s) => ({
      ...s,
      isActive: this.clients.has(s.sessionId),
    }));
  }

  // Reinicia el cliente de una sesión si no está activo en memoria.
  // Busca el userId en la BD y vuelve a llamar a initializeClient.
  async restartSession(sessionId: string): Promise<void> {
    if (this.clients.has(sessionId)) {
      return; // Ya está activo, no hacemos nada
    }
    const session = await this.sessionRepo.findOne({ where: { sessionId } });
    if (!session) {
      throw new NotFoundException(`Sesión ${sessionId} no encontrada`);
    }
    if (session.name) this.sessionNames.set(sessionId, session.name);
    this.deletedSessions.delete(sessionId);
    // Volvemos a poner el estado en Pending y arrancamos el cliente
    await this.sessionRepo.update(
      { sessionId },
      { status: SESSION_STATUS.PENDING },
    );
    this.initializeClient(sessionId, session.userId).catch((err) =>
      this.logger.error(`Error reiniciando ${sessionId}: ${err.message}`),
    );
  }

  // Verifica si UN número tiene WhatsApp usando una sesión concreta.
  // Devuelve el JID (ej. '593999016890@c.us') si existe, o null si no.
  async verifyNumber(sessionId: string, phone: string): Promise<string | null> {
    // Limpiamos el número: solo dígitos
    const sanitized = phone.replace(/\D/g, '');
    if (!sanitized) return null;

    return this.withSessionOperation(sessionId, async () => {
      const client = this.clients.get(sessionId);
      if (!client) {
        throw new Error(`La sesión ${sessionId} no está conectada`);
      }

      try {
        // getNumberId devuelve null si el número no tiene WhatsApp
        const numberId = await client.getNumberId(sanitized);
        if (!numberId) return null;
        // _serialized tiene el formato correcto: '593...@c.us'
        return numberId._serialized;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : undefined;
        this.logger.error(`Error verificando ${sanitized}: ${message}`, stack);
        throw error;
      }
    });
  }

  // Verifica una LISTA de números con pausa configurable entre cada uno.
  // Devuelve los válidos y los inválidos.
  async verifyNumbers(
    sessionId: string,
    numbers: string[],
    delayMs = 500, // pausa entre verificaciones (parametrizable)
  ): Promise<{ valid: string[]; invalid: string[]; failed: string[] }> {
    const valid: string[] = [];
    const invalid: string[] = [];
    const failed: string[] = [];

    for (const raw of numbers) {
      const sanitized = raw.replace(/\D/g, '');
      if (!sanitized) {
        invalid.push(raw);
        continue;
      }

      try {
        const numberId = await this.verifyNumber(sessionId, sanitized);
        if (numberId) {
          valid.push(numberId);
        } else {
          invalid.push(sanitized);
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Error verificando ${sanitized}: ${message}`);
        failed.push(sanitized);
      }

      // Pausa configurable entre verificaciones
      await new Promise((r) => setTimeout(r, delayMs));
    }

    return { valid, invalid, failed };
  }
}
