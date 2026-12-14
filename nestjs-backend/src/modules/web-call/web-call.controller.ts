import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CreateWebCallDto } from './dto/create-web-call.dto';
import { WebCallService } from './web-call.service';

@Controller('web-call')
@UseGuards(JwtAuthGuard)
export class WebCallController {
  constructor(private readonly webCallService: WebCallService) {}

  /**
   * Prepare a browser test call and return a single-use ticket. The browser
   * then opens the WebSocket at `wsPath?ticket=…` (a socket cannot send the
   * Authorization header, so the JWT never goes into a URL).
   */
  @Post('session')
  @HttpCode(201)
  createSession(@Body() body: CreateWebCallDto, @CurrentUser('id') userId: string) {
    return this.webCallService.createSession(userId, body);
  }
}
