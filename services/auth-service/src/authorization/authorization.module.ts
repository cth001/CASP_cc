import { Module } from '@nestjs/common';
import { AuthorizationController } from './authorization.controller';
import { AuthorizationService } from './authorization.service';
import { IamClientService } from '../common/iam-client.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';

@Module({
  controllers: [AuthorizationController],
  providers: [AuthorizationService, IamClientService, KafkaProducerService],
  exports: [AuthorizationService],
})
export class AuthorizationModule {}
