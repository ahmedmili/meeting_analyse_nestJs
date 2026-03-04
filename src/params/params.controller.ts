import { Controller, Get } from '@nestjs/common';

@Controller('params')
export class ParamsController {
  @Get('categories')
  getCategories() {
    return [
      { id: 'audio-recording', name: 'Enregistrement audio', slug: 'audio-recording' },
      { id: 'meeting', name: 'Réunion', slug: 'meeting' },
      { id: 'interview', name: 'Interview', slug: 'interview' },
    ];
  }

  @Get('models')
  getModels() {
    return [
      { model_id: 'default', name: 'Résumé par défaut', description: 'Modèle par défaut' },
    ];
  }
}
