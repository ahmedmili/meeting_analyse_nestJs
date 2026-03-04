import { Controller, Get, Query } from '@nestjs/common';

@Controller('users')
export class UsersController {
  @Get('search')
  search(
    @Query('query') query: string,
    @Query('paginate') paginate: string,
    @Query('limit') limit: string,
    @Query('page') page: string,
  ) {
    const q = (query ?? '').trim().toLowerCase();
    const mockUsers = [
      { id: 'user-1', name: 'Utilisateur', email: 'user@example.com' },
      { id: 'audio-recorder', name: 'Audio Recorder', email: 'recorder@local' },
    ];
    if (!q) {
      return mockUsers;
    }
    return mockUsers.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q),
    );
  }
}
