export class UnsuccessfulRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

type ServiceName = 'premiummailsettings';

export const DEFAULT_SETUP_URL = 'https://setup.icloud.com/setup/ws/1';
export const CN_SETUP_URL = 'https://setup.icloud.com.cn/setup/ws/1';

class ICloudClient {
  constructor(
    readonly setupUrl: typeof DEFAULT_SETUP_URL | typeof CN_SETUP_URL,
    public webservices?: Record<ServiceName, { url: string; status: string }>
  ) {}

  public async request(
    method: 'GET' | 'POST',
    url: string,
    options: {
      headers?: Record<string, string>;
      data?: Record<string, unknown>;
    } = {}
  ): Promise<unknown> {
    const { headers = {}, data = undefined } = options;

    const response = await fetch(url, {
      method,
      headers,
      body: data !== undefined ? JSON.stringify(data) : undefined,
    });

    if (!response.ok) {
      throw new UnsuccessfulRequestError(
        `Request to ${method} ${url} failed with status code ${response.status}`,
        response.status
      );
    }

    if (url === `${this.setupUrl}/logout`) {
      const body = await response.text();
      return body.trim() ? JSON.parse(body) : undefined;
    }
    return await response.json();
  }

  public webserviceUrl(serviceName: ServiceName): string {
    if (this.webservices === undefined) {
      throw new Error('webservices have not been initialised');
    }
    return this.webservices[serviceName].url;
  }

  public async isAuthenticated(): Promise<boolean> {
    return (await this.checkAuthentication()) === true;
  }

  // true: signed in. false: iCloud says the session is no longer valid.
  // undefined: could not tell (offline, iCloud down or rate limiting), so
  // callers should keep the saved sign-in instead of throwing it away.
  public async checkAuthentication(): Promise<boolean | undefined> {
    return this.validateSession().catch(() => undefined);
  }

  // Screens need the original connection error to display to the user.
  public async validateSession(): Promise<boolean> {
    try {
      await this.validateToken();
      return true;
    } catch (e) {
      const status = e instanceof UnsuccessfulRequestError ? e.status : 0;
      if (
        status &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
      ) {
        return false;
      }
      throw e;
    }
  }

  public async validateToken(): Promise<void> {
    const { webservices } = (await this.request(
      'POST',
      `${this.setupUrl}/validate`
    )) as {
      webservices: ICloudClient['webservices'];
    };

    if (webservices) {
      this.webservices = webservices;
    }
  }

  public async signOut(
    options: { trust: boolean } = { trust: false }
  ): Promise<void> {
    const { trust } = options;
    const result = (await this.request('POST', `${this.setupUrl}/logout`, {
      data: {
        trustBrowsers: trust,
        allBrowsers: trust,
      },
    })) as { success?: boolean; error?: { errorMessage?: string } } | undefined;
    if (result?.success === false || result?.error) {
      throw new Error(result.error?.errorMessage || 'Sign out');
    }
  }
}

export type HmeEmail = {
  origin: 'ON_DEMAND' | 'SAFARI';
  anonymousId: string;
  domain: string;
  forwardToEmail: string;
  hme: string;
  isActive: boolean;
  label: string;
  note: string;
  createTimestamp: number;
  recipientMailId: string;
};

export type ListHmeResult = {
  hmeEmails: HmeEmail[];
  selectedForwardTo: string;
  forwardToEmails: string[];
};

type PremiumMailSettingsResponse<T = unknown> = {
  success: boolean;
  result: T;
  error?: {
    errorMessage: string;
  };
};

export class GenerateHmeException extends Error {}
export class ReserveHmeException extends Error {}
export class UpdateHmeMetadataException extends Error {}
export class DeactivateHmeException extends Error {}
export class ReactivateHmeException extends Error {}
export class DeleteHmeException extends Error {}
export class UpdateFwdToHmeException extends Error {}

export class PremiumMailSettings {
  private readonly baseUrl: string;
  private readonly v2BaseUrl: string;
  constructor(readonly client: ICloudClient) {
    this.baseUrl = `${client.webserviceUrl('premiummailsettings')}/v1`;
    this.v2BaseUrl = `${client.webserviceUrl('premiummailsettings')}/v2`;
  }

  async listHme(): Promise<ListHmeResult> {
    const response = (await this.client.request(
      'GET',
      `${this.v2BaseUrl}/hme/list`
    )) as PremiumMailSettingsResponse<ListHmeResult>;
    if (response.success === false || !response.result) {
      throw new Error(response.error?.errorMessage);
    }
    return response.result;
  }

  async generateHme(): Promise<string> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/generate`
    )) as PremiumMailSettingsResponse<{ hme: string }>;

    if (!response.success) {
      throw new GenerateHmeException(response.error?.errorMessage);
    }

    return response.result.hme;
  }

  async reserveHme(
    hme: string,
    label: string,
    note:
      | string
      | undefined = 'Generated through the iCloud Hide My Email browser extension'
  ): Promise<HmeEmail> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/reserve`,
      { data: { hme, label, note } }
    )) as PremiumMailSettingsResponse<{ hme: HmeEmail }>;

    if (!response.success) {
      throw new ReserveHmeException(response.error?.errorMessage);
    }

    return response.result.hme;
  }

  async updateHmeMetadata(
    anonymousId: string,
    label: string,
    note?: string
  ): Promise<void> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/updateMetaData`,
      { data: { anonymousId, label, note } }
    )) as PremiumMailSettingsResponse;

    if (!response.success) {
      throw new UpdateHmeMetadataException('Failed to update HME metadata');
    }
  }

  async deactivateHme(anonymousId: string): Promise<void> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/deactivate`,
      { data: { anonymousId } }
    )) as PremiumMailSettingsResponse;

    if (!response.success) {
      throw new DeactivateHmeException('Failed to deactivate HME');
    }
  }

  async reactivateHme(anonymousId: string): Promise<void> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/reactivate`,
      { data: { anonymousId } }
    )) as PremiumMailSettingsResponse;

    if (!response.success) {
      throw new ReactivateHmeException('Failed to reactivate HME');
    }
  }

  async deleteHme(anonymousId: string): Promise<void> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/delete`,
      { data: { anonymousId } }
    )) as PremiumMailSettingsResponse;

    if (!response.success) {
      throw new DeleteHmeException('Failed to delete HME');
    }
  }

  async updateForwardToHme(forwardToEmail: string): Promise<void> {
    const response = (await this.client.request(
      'POST',
      `${this.baseUrl}/hme/updateForwardTo`,
      { data: { forwardToEmail } }
    )) as PremiumMailSettingsResponse;

    if (!response.success) {
      throw new UpdateFwdToHmeException(
        'Failed to update the Forward To email.'
      );
    }
  }
}

export default ICloudClient;
