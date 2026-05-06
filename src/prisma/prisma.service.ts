import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit() {
    try {
      await this.$connect();
      this.logger.log('PostgreSQL connecté');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error('Connexion PostgreSQL échouée :', message);
      const allowStartupWithoutDb = (process.env.ALLOW_STARTUP_WITHOUT_DB ?? '').toLowerCase() === 'true';
      if (!allowStartupWithoutDb) {
        throw e;
      }
      this.logger.warn('ALLOW_STARTUP_WITHOUT_DB=true: application démarrée malgré indisponibilité DB.');
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
