import { Module } from '@nestjs/common';
import { SystemModeController } from './system-mode.controller';
import { SystemModeService } from './system-mode.service';

@Module({
  controllers: [SystemModeController],
  providers: [SystemModeService],
  exports: [SystemModeService],
})
export class SystemModeModule {}
