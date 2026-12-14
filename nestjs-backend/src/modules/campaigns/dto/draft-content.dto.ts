import { ArrayMinSize, IsArray, IsIn } from 'class-validator';

export const CONTENT_CHANNELS = ['call', 'email', 'sms'] as const;

/** POST /campaigns/draft-content: AI drafts for the channels this campaign uses. */
export class DraftContentDto {
  @IsArray() @ArrayMinSize(1, { message: 'Choose at least one channel' })
  @IsIn(CONTENT_CHANNELS, { each: true, message: `channels must be among: ${CONTENT_CHANNELS.join(', ')}` })
  channels: Array<(typeof CONTENT_CHANNELS)[number]>;
}
