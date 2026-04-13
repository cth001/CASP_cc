import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as crypto from 'crypto';

export interface IamMfaVerifyResult {
  valid: boolean;
}

/**
 * IamClientService
 *
 * Service-to-service HTTP client that calls IAM's internal MFA verification
 * endpoint. Auth-Service authenticates as a service caller using its own
 * X-Service-Key (SHA-256 of AUTH_TO_IAM_API_KEY env var).
 *
 * IAM endpoint:  POST {IAM_BASE_URL}/internal/mfa/verify
 * Request body:  { userId: string; code: string }
 * Response body: { valid: boolean }
 *
 * Fail-CLOSED: any network or IAM error throws ServiceUnavailableException —
 * unlike the risk engine (fail-open), authorization is a hard security gate
 * and must not silently pass on IAM failure.
 */
@Injectable()
export class IamClientService {
  private readonly logger = new Logger(IamClientService.name);
  private readonly iamBaseUrl: string;
  private readonly serviceKeyHash: string;

  constructor() {
    this.iamBaseUrl = process.env.IAM_BASE_URL ?? 'http://iam-service:3005';
    const rawKey = process.env.AUTH_TO_IAM_API_KEY ?? '';
    this.serviceKeyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  }

  async verifyMfa(userId: string, code: string): Promise<boolean> {
    const url = `${this.iamBaseUrl}/internal/mfa/verify`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Service-Key': this.serviceKeyHash,
        },
        body: JSON.stringify({ userId, code }),
        signal: AbortSignal.timeout(5_000), // 5 s timeout
      });
    } catch (err) {
      this.logger.error(`IAM MFA verify network error: ${(err as Error).message}`);
      throw new ServiceUnavailableException(
        'Authorization service temporarily unavailable — cannot verify MFA code',
      );
    }

    if (!res.ok) {
      this.logger.error(`IAM MFA verify returned HTTP ${res.status}`);
      throw new ServiceUnavailableException(
        'Authorization service temporarily unavailable — IAM returned error',
      );
    }

    const body = (await res.json()) as IamMfaVerifyResult;
    return body.valid === true;
  }
}
