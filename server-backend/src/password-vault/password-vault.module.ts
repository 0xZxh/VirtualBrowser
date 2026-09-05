import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { EnvironmentsModule } from '../environments/environments.module'
import { PasswordVaultController } from './password-vault.controller'
import { PasswordVaultService } from './password-vault.service'

@Module({
  imports: [AuthModule, EnvironmentsModule],
  controllers: [PasswordVaultController],
  providers: [PasswordVaultService],
  exports: [PasswordVaultService]
})
export class PasswordVaultModule {}
