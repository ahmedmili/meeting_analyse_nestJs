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
      this.logger.error('Connexion PostgreSQL échouée :', e instanceof Error ? e.message : String(e));
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
