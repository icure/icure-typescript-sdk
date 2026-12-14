import { AuthenticationProvider } from './AuthenticationProvider'
import { UserGroup } from '../../icc-api/model/UserGroup'
import { AuthService } from './AuthService'
import { DigitalIdProvider, IccAuthApi, LoginLocation, LoginLockedError, LoginOptions, OAuthThirdParty } from '../../icc-api'
import { XHR } from '../../icc-api/api/XHR'
import XHRError = XHR.XHRError
import { decodeJwtClaims, isJwtInvalidOrExpired } from './JwtUtils'
import { AuthenticationResponse } from '../../icc-api/model/AuthenticationResponse'

/**
 * Needed by a {@link SmartAuthProvider} to get the secrets (password, token, etc.) for authentication to the iCure SDK as needed.
 */
export interface AuthSecretProvider {
  /**
   * Provides a secret for authentication to the iCure SDK.
   *
   * ## Accepted secrets
   *
   * The method will be provided with an array of the secrets types that are acceptable (`acceptedSecrets`). Usually this array will contain multiple
   * elements, but this depends on the group configuration, the user (if he has 2fa setup or not), or the operation being performed. For groups using
   * default configurations and for patients without 2fa enabled for example the array will always contain the {@link AuthSecretType.PASSWORD} element.
   * Usually the array contain also the {@link AuthSecretType.LONG_LIVED_TOKEN} element, but if the user is attempting to perform a sensitive operations
   * such as changing his password the default group configuration does not allow for the user to authenticate using a JWT obtained from a long-lived
   * token for this operation, meaning the array will not contain the {@link AuthSecretType.LONG_LIVED_TOKEN} element.
   *
   * Regardless of the number of elements in the array only one secret of the accepted types is sufficient for the operation to succeed.
   *
   * ## TWO_FACTOR_AUTHENTICATION_TOKEN secret type
   *
   * The {@link AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN} secret type is only used when the user has 2fa enabled. In this case the SDK will call
   * this method twice, once containing the {@link AuthSecretType.PASSWORD} element in the `acceptedSecrets` array, and if the provided secret is a
   * valid password the SDK will immediately call this method again, this time containing the {@link AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN}
   * instead of the {@link AuthSecretType.PASSWORD} element.
   *
   * Any future call to this method from the same provider instance will not contain the {@link AuthSecretType.PASSWORD} element anymore, as it is
   * cached, but it may contain the {@link AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN} element instead.
   *
   * Note that the 2fa token is not needed for logging in through a long-lived or short-lived token, it is only used in combination with a password.
   * If the user is using 2fa, and you get in input as `acceptedSecrets` an array `[PASSWORD, LONG_LIVED_TOKEN, SHORT_LIVED_TOKEN]`, and you pass to
   * authenticate a long-lived token, the SDK will not call this method again to ask for the 2fa token.
   *
   * @param acceptedSecrets the types of secrets that are acceptable for the operation being performed.
   * @param previousAttempts the secrets that were previously attempted by the SDK for this operation. This array will be empty the first time this
   * method is called for a given operation, but it may contain multiple elements if the SDK has already called this method multiple times because the
   * previously returned secrets were not valid. The first element is the first secret that was attempted, and the last element is the most recently
   * attempted.
   * Secrets refused because the login was locked are not included: they may be valid (see `lastAttemptLocked`).
   * @param isUpgradeRequest specifies if the secret was requested to upgrade an existing and valid jwt.
   * @param lastAttemptLocked true if the last secret attempted was refused because the login of the user is temporarily locked after too many
   * authentication failures. While locked, every {@link AuthSecretType.PASSWORD}, {@link AuthSecretType.LONG_LIVED_TOKEN},
   * {@link AuthSecretType.SHORT_LIVED_TOKEN} or {@link AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN} is refused, even if valid: you can either
   * wait and retry later, or use another kind of secret if accepted (e.g. {@link AuthSecretType.DIGITAL_ID} or
   * {@link AuthSecretType.EXTERNAL_AUTHENTICATION}), which is not affected by the lock.
   * @return a promise that resolves with the secret and the secret type to use for authentication. If the promise rejects then the ongoing SDK
   * operation will fail without being re-attempted.
   */
  getSecret(
    acceptedSecrets: AuthSecretType[],
    previousAttempts: AuthSecretDetails[],
    isUpgradeRequest: boolean,
    lastAttemptLocked: boolean
  ): Promise<AuthSecretDetails>
}

// We may want to add some onSuccess callback in future or similar
export type AuthSecretDetails =
  | {
      value: string
      secretType: Exclude<AuthSecretType, AuthSecretType.EXTERNAL_AUTHENTICATION | AuthSecretType.DIGITAL_ID | AuthSecretType.ICURE_CLOUD>
    }
  | { value: string; secretType: AuthSecretType.EXTERNAL_AUTHENTICATION; oauthType: OAuthThirdParty }
  | { value: string; secretType: AuthSecretType.DIGITAL_ID; provider: DigitalIdProvider }
  | { value: string; secretType: AuthSecretType.ICURE_CLOUD; issuer: string }

/**
 * Represents a type of secret that can be used for authentication with iCure.
 */
export enum AuthSecretType {
  /**
   * Password chosen by the user.
   */
  PASSWORD = 'PASSWORD', // pragma: allowlist secret
  /**
   * Time based one time password provided by authenticator applications, generated on the basis of a timestamp and a shared secret between the iCure
   * server and the authenticator application.
   */
  TWO_FACTOR_AUTHENTICATION_TOKEN = 'TWO_FACTOR_AUTHENTICATION_TOKEN',
  /**
   * A short-lived iCure token, an internal authentication token that lasts 5 minutes or less. Unlike passwords these tokens usually are generated by
   * some component of iCure, and are not chosen by the user.
   */
  SHORT_LIVED_TOKEN = 'SHORT_LIVED_TOKEN',
  /**
   * A long-lived iCure token, an internal authentication token that lasts longer than 5 minutes. Unlike passwords these tokens usually are generated
   * by some component of iCure, and are not chosen by the user.
   */
  LONG_LIVED_TOKEN = 'LONG_LIVED_TOKEN',
  /**
   * A token provided by an external authentication provider (e.g. Oauth/Google).
   * Not yet in use.
   */
  EXTERNAL_AUTHENTICATION = 'EXTERNAL_AUTHENTICATION',
  /**
   * A special case of external authentication where the provider is a digital identity provider.
   */
  DIGITAL_ID = 'DIGITAL_ID',
  /**
   * The secret is an authentication token for a cloud instance of icure (kraken-cloud).
   * Supported only on lite instances.
   */
  ICURE_CLOUD = 'ICURE_CLOUD',
}

export type SmartAuthProviderInitialSecret =
  | { password: string }
  | { longToken: string }
  | { oauthToken: string; oauthType: OAuthThirdParty }
  | { digitalIdToken: string; provider: DigitalIdProvider }
  | { cloudToken: string; issuer: string }

// Here starts internal entities that should not be used directly.

/**
 * @internal this class is meant for internal use only and may be changed without notice. The SmartAuthProvider will be initialised automatically
 * by the iCure api depending on the authentication options you provide.
 *
 * An authentication provider that automatically requests secrets for authentication as needed.
 *
 * This authentication provider can be initialised already with some secrets or tokens, and the provider will cache them and use them as needed for
 * as long as they remain valid. If at any point however the provider needs an updated secret or a secret of a different kind it will automatically
 * request this to the {@link SmartAuthProvider} to get the secret.
 *
 * An advantage of using this provider over others is that in case all the cached tokens and secrets were to expire while performing a request,
 * instead of having the request fail the provider will ask for new secrets from the {@link SmartAuthProvider} and the request will automatically
 * be retried with the new secret. Additionally, the provider may request updated secrets also for performing some sensitive operations (e.g. changing
 * password of the user) even if the cached tokens and/or did not expire. This could be the case for example if the cached secret is a long-lived
 * token, but in order to change the password the user needs to provide his current password.
 *
 * Note that in this context the cache of secrets and token is in memory only, and is not persisted in any way. Different instances of this provider
 * will not share the same cache.
 *
 */
export class SmartAuthProvider implements AuthenticationProvider {
  /**
   * Initialises a {@link SmartAuthProvider}.
   * @param authApi an "anonymous" {@link IccAuthApi} to use for authentication.
   * @param login
   * @param secretProvider
   * @param loginLocation where to login, see {@link LoginLocation}. With a group id, the provider starts in that group.
   * @param props optional initialisation properties.
   * - loginGroupId: the group to prefer on login, and where the provider starts. Useful with a project id location; with a group id location it
   *   must be the same group.
   */
  static async initialise(
    authApi: IccAuthApi,
    login: string | undefined,
    secretProvider: AuthSecretProvider,
    loginLocation: LoginLocation,
    props: {
      initialSecret?: SmartAuthProviderInitialSecret
      initialAuthToken?: string
      initialRefreshToken?: string
      loginGroupId?: string
      debugLog?: boolean
    } = {}
  ): Promise<SmartAuthProvider> {
    let initialSecret: CachedSecretType | undefined = undefined
    let initialAuthToken: string | undefined = props.initialAuthToken
    let initialRefreshToken: string | undefined = props.initialRefreshToken
    if ('groupId' in loginLocation && props.loginGroupId != undefined && props.loginGroupId !== loginLocation.groupId) {
      throw new Error(`The loginGroupId (${props.loginGroupId}) differs from the group id of the login location (${loginLocation.groupId}).`)
    }
    const loginGroupId = props.loginGroupId ?? ('groupId' in loginLocation ? loginLocation.groupId : undefined)
    const loginOptions: LoginOptions = loginGroupId != undefined ? { ...loginLocation, groupId: loginGroupId } : loginLocation
    if (props.initialSecret) {
      if ('password' in props.initialSecret) {
        if (login == undefined) throw new Error('To use a password initial secret you must provide a login identifier')
        initialSecret = { value: props.initialSecret.password, type: ServerAuthenticationClass.PASSWORD }
      } else if ('longToken' in props.initialSecret) {
        if (login == undefined) throw new Error('To use a password initial secret you must provide a login identifier')
        initialSecret = { value: props.initialSecret.longToken, type: ServerAuthenticationClass.LONG_LIVED_TOKEN }
      } else if ('oauthToken' in props.initialSecret) {
        if (longLivedOAuthTokens.has(props.initialSecret.oauthType)) {
          initialSecret = {
            value: props.initialSecret.oauthToken,
            type: ServerAuthenticationClass.EXTERNAL_AUTHENTICATION,
            oauthType: props.initialSecret.oauthType,
          }
        } else {
          try {
            const authResponse = await authApi.loginWithThirdPartyToken(props.initialSecret.oauthType, props.initialSecret.oauthToken, loginOptions)
            if (authResponse.token != undefined && authResponse.refreshToken != undefined) {
              initialAuthToken = authResponse.token
              initialRefreshToken = authResponse.refreshToken
            }
          } catch (_) {
            /* ignored */
          }
        }
      } else if ('digitalIdToken' in props.initialSecret) {
        try {
          const authResponse = await authApi.loginWithThirdPartyToken(props.initialSecret.provider, props.initialSecret.digitalIdToken, loginOptions)
          if (authResponse.token != undefined && authResponse.refreshToken != undefined) {
            initialAuthToken = authResponse.token
            initialRefreshToken = authResponse.refreshToken
          }
        } catch (_) {
          /* ignored */
        }
      } else {
        try {
          const authResponse = await authApi.loginWithCloudToken(props.initialSecret.issuer, props.initialSecret.cloudToken)
          if (authResponse.token != undefined && authResponse.refreshToken != undefined) {
            initialAuthToken = authResponse.token
            initialRefreshToken = authResponse.refreshToken
          }
        } catch (_) {
          /* ignored */
        }
      }
    }
    return new SmartAuthProvider(
      new TokenProvider(
        login,
        loginGroupId,
        initialSecret,
        initialAuthToken,
        initialRefreshToken,
        authApi,
        secretProvider,
        props.debugLog != undefined ? props.debugLog : true,
        loginLocation
      ),
      loginGroupId
    )
  }

  private constructor(private readonly tokenProvider: TokenProvider, private readonly groupId: string | undefined) {}

  getAuthService(): AuthService {
    return new SmartAuthService(this.tokenProvider)
  }

  async switchGroup(newGroupId: string, matches: Array<UserGroup>): Promise<AuthenticationProvider> {
    if (newGroupId == this.groupId) return Promise.resolve(this)
    if (!matches.find((match) => match.groupId == newGroupId)) throw new Error('New group id not found in matches.')
    const switchedProvider = await this.tokenProvider.switchedGroup(newGroupId)
    return new SmartAuthProvider(switchedProvider, newGroupId)
  }

  getIcureTokens(): Promise<{ token: string; refreshToken: string } | undefined> {
    return this.tokenProvider.getCachedTokensOrLoad()
  }
}

enum ServerAuthenticationClass {
  DIGITAL_ID = 60,
  TWO_FACTOR_AUTHENTICATION = 50,
  SHORT_LIVED_TOKEN = 40,
  EXTERNAL_AUTHENTICATION = 30,
  PASSWORD = 20,
  LONG_LIVED_TOKEN = 10,
}
// Secrets lasting more than 5 minutes -> makes sense to reuse them to get an elevated security jwt
type LongLivedSecretType = ServerAuthenticationClass.LONG_LIVED_TOKEN | ServerAuthenticationClass.PASSWORD
type CachedSecretType =
  | { value: string; type: LongLivedSecretType | undefined }
  | { value: string; type: ServerAuthenticationClass.EXTERNAL_AUTHENTICATION; oauthType: OAuthThirdParty }
// In some providers Oauth tokens may have short duration or may be usable only once. We only want to cache them if they are going to be reusable and
// if they last more than 5 minutes.
const longLivedOAuthTokens = new Set([OAuthThirdParty.GOOGLE])
class TokenProvider {
  constructor(
    private login: string | undefined,
    private groupId: string | undefined,
    private currentLongLivedSecret: CachedSecretType | undefined,
    private cachedToken: string | undefined,
    private cachedRefreshToken: string | undefined,
    private readonly authApi: IccAuthApi,
    private readonly authSecretProvider: AuthSecretProvider,
    private readonly debugLog: boolean,
    private readonly loginLocation: LoginLocation
  ) {}

  private debugCacheInfo(): String {
    return `\n\tcached bearer exp: ${this.cachedToken ? decodeJwtClaims(this.cachedToken)['exp'] : 'none'}\n\tcached refresh exp ${
      this.cachedRefreshToken ? decodeJwtClaims(this.cachedRefreshToken)['exp'] : 'none'
    }\n\tcached secret: ${this.currentLongLivedSecret?.value != undefined}\n\tcached secret type: ${this.currentLongLivedSecret?.type}`
  }

  async getCachedOrRefreshedOrNewToken(): Promise<{ token: string; type: RetrievedTokenType }> {
    if (!!this.cachedToken && !isJwtInvalidOrExpired(this.cachedToken)) {
      return { token: this.cachedToken, type: RetrievedTokenType.CACHED }
    } else if (!!this.cachedRefreshToken && !isJwtInvalidOrExpired(this.cachedRefreshToken)) {
      return this.refreshAndCacheToken(this.cachedRefreshToken)
    } else {
      return { token: await this.getAndCacheNewToken(undefined), type: RetrievedTokenType.NEW }
    }
  }

  async getCachedTokensOrLoad(): Promise<{ token: string; refreshToken: string }> {
    if (!this.cachedToken || !this.cachedRefreshToken) {
      await this.getAndCacheNewToken(undefined)
    }
    return { token: this.cachedToken!, refreshToken: this.cachedRefreshToken! }
  }

  async getNewTokenWithClass(minimumAuthenticationClass: number): Promise<string> {
    return await this.getAndCacheNewToken(minimumAuthenticationClass)
  }

  private async getAndCacheNewToken(minimumAuthenticationClassLevel: number | undefined): Promise<string> {
    const { token, refreshToken } = await this.getNewToken(minimumAuthenticationClassLevel ?? 0)
    this.cachedToken = token
    this.cachedRefreshToken = refreshToken
    return token
  }

  private async refreshAndCacheToken(refreshToken: string): Promise<{ token: string; type: RetrievedTokenType }> {
    if (this.debugLog) console.log(`Attempting to refresh bearer token ${this.debugCacheInfo()}`)
    return await this.authApi.refreshAuthenticationJWT(refreshToken).then(
      (authResult) => {
        if (!authResult.token) throw new Error('Internal error: refresh succeeded but no token was returned. Unsupported backend version?')
        this.cachedToken = authResult.token
        return { token: authResult.token, type: RetrievedTokenType.REFRESHED }
      },
      async () => ({ token: await this.getAndCacheNewToken(undefined), type: RetrievedTokenType.NEW })
    )
  }

  private async getNewToken(minimumAuthenticationClassLevel: number): Promise<{ token: string; refreshToken: string }> {
    if (this.debugLog) console.log(`Attempting to get new token for auth class ${minimumAuthenticationClassLevel} ${this.debugCacheInfo()}`)
    if (!!this.currentLongLivedSecret && (!this.currentLongLivedSecret.type || this.currentLongLivedSecret.type >= minimumAuthenticationClassLevel)) {
      if (this.debugLog) console.log('Using cached secret')
      const resultWithCachedSecret = await this.doGetTokenWithSecret({ cached: this.currentLongLivedSecret }, minimumAuthenticationClassLevel)
      if ('success' in resultWithCachedSecret) {
        if (this.debugLog) console.log('New token using cached secret success')
        return resultWithCachedSecret.success
      } else if (
        resultWithCachedSecret.failure === DoGetTokenResultFailureReason.NEEDS_2FA &&
        minimumAuthenticationClassLevel <= ServerAuthenticationClass.TWO_FACTOR_AUTHENTICATION
      ) {
        if (this.debugLog) console.log('New token using cached secret requires 2fa')
        return this.askTotpAndGetToken(this.currentLongLivedSecret.value, minimumAuthenticationClassLevel)
      } else {
        if (this.debugLog) console.log('New token using cached secret failed')
        return this.askSecretAndGetToken(
          minimumAuthenticationClassLevel,
          true,
          resultWithCachedSecret.failure === DoGetTokenResultFailureReason.LOCKED
        )
      }
    } else {
      if (this.debugLog) console.log('No cached credentials of correct auth class found')
      return this.askSecretAndGetToken(minimumAuthenticationClassLevel, true)
    }
  }

  private async askSecretAndGetToken(
    minimumAuthenticationClassLevel: number,
    passwordIsValidAs2fa: boolean,
    initialAttemptLocked: boolean = false
  ): Promise<{ token: string; refreshToken: string }> {
    const acceptedSecrets = [
      minimumAuthenticationClassLevel <= ServerAuthenticationClass.LONG_LIVED_TOKEN && this.login != undefined
        ? [AuthSecretType.LONG_LIVED_TOKEN]
        : [],
      minimumAuthenticationClassLevel <= ServerAuthenticationClass.SHORT_LIVED_TOKEN && this.login != undefined
        ? [AuthSecretType.SHORT_LIVED_TOKEN]
        : [],
      minimumAuthenticationClassLevel <= ServerAuthenticationClass.TWO_FACTOR_AUTHENTICATION &&
      this.login != undefined &&
      (passwordIsValidAs2fa || minimumAuthenticationClassLevel <= ServerAuthenticationClass.PASSWORD)
        ? [AuthSecretType.PASSWORD]
        : [],
      minimumAuthenticationClassLevel <= 0 ? [AuthSecretType.ICURE_CLOUD] : [],
      minimumAuthenticationClassLevel <= ServerAuthenticationClass.DIGITAL_ID ? [AuthSecretType.DIGITAL_ID] : [],
      minimumAuthenticationClassLevel <= ServerAuthenticationClass.EXTERNAL_AUTHENTICATION ? [AuthSecretType.EXTERNAL_AUTHENTICATION] : [],
    ].flat()
    if (!acceptedSecrets.length)
      throw new Error('Internal error: no secret type is accepted for this request. Group may be misconfigured, or client may be outdated.')
    const attempts: AuthSecretDetails[] = []
    let lastAttemptLocked = initialAttemptLocked
    if (this.debugLog) console.log(`Asking for secret and getting token for auth class ${minimumAuthenticationClassLevel} ${this.debugCacheInfo()}`)
    while (true) {
      const secretDetails = await this.authSecretProvider.getSecret(
        [...acceptedSecrets],
        [...attempts],
        minimumAuthenticationClassLevel > 0,
        lastAttemptLocked
      )
      if (!acceptedSecrets.includes(secretDetails.secretType))
        throw new Error(`Accepted secret types are ${JSON.stringify(acceptedSecrets)}, but got a secret of type ${secretDetails.secretType}.`)
      const result = await this.doGetTokenWithSecret({ new: secretDetails }, minimumAuthenticationClassLevel)
      lastAttemptLocked = 'failure' in result && result.failure === DoGetTokenResultFailureReason.LOCKED
      // A locked secret was not judged, it may be valid
      if (!lastAttemptLocked) attempts.push(secretDetails)
      if ('success' in result) {
        this.updateCachedSecret(secretDetails)
        return result.success
      } else if (result.failure == DoGetTokenResultFailureReason.NEEDS_2FA) {
        return this.askTotpAndGetToken(secretDetails.value, minimumAuthenticationClassLevel)
      } else if (secretDetails.secretType == AuthSecretType.PASSWORD && result.failure == DoGetTokenResultFailureReason.INVALID_AUTH_CLASS_LEVEL) {
        // If we tried a password, and it turns out that the user has 2fa not enabled next time we don't consider password valid
        return this.askSecretAndGetToken(minimumAuthenticationClassLevel, false)
      } // else retry
    }
  }

  private async askTotpAndGetToken(password: string, minimumAuthenticationClassLevel: number): Promise<{ token: string; refreshToken: string }> {
    if (minimumAuthenticationClassLevel > ServerAuthenticationClass.TWO_FACTOR_AUTHENTICATION)
      throw new Error(
        "Internal error: asking for totp to login but minimumAuthenticationClassLevel is higher than TWO_FACTOR_AUTHENTICATION's level."
      )
    const attempts: AuthSecretDetails[] = []
    let lastAttemptLocked = false
    while (true) {
      const details = await this.authSecretProvider.getSecret(
        [AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN],
        [...attempts],
        false,
        lastAttemptLocked
      )
      if (details.secretType != AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN)
        throw new Error(`Was expecting a 2fa token but got a secret of type ${details.secretType}.`)
      const result = await this.doGetTokenWithSecret(
        { new: { value: `${password}|${details.value}`, secretType: AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN } },
        minimumAuthenticationClassLevel
      )
      lastAttemptLocked = 'failure' in result && result.failure === DoGetTokenResultFailureReason.LOCKED
      // A locked 2fa token was not judged, it may be valid
      if (!lastAttemptLocked) attempts.push(details)
      if ('success' in result) {
        this.updateCachedSecret({ value: password, secretType: AuthSecretType.PASSWORD })
        return result.success
      } else if (result.failure != DoGetTokenResultFailureReason.INVALID_2FA && result.failure != DoGetTokenResultFailureReason.LOCKED) {
        throw new Error(`Unexpected error while trying to login with (previously) valid password and 2fa token ${result.failure}.`)
      } // else retry
    }
  }

  private async doGetTokenWithSecret(
    secretDetails: { new: AuthSecretDetails } | { cached: CachedSecretType },
    minimumAuthenticationClassLevel: number
  ): Promise<DoGetTokenResult> {
    let authResultPromise: Promise<AuthenticationResponse>
    if ('cached' in secretDetails) {
      const secret = secretDetails.cached
      if ('oauthType' in secret && !!secret.oauthType) {
        authResultPromise = this.authApi.loginWithThirdPartyToken(secret.oauthType, secret.value, this.getLoginOptions())
      } else {
        authResultPromise = this.authApi.login({ username: this.login, password: secret.value }, this.getLoginOptions())
      }
    } else {
      const secret = secretDetails.new
      if (secret.secretType == AuthSecretType.DIGITAL_ID) {
        authResultPromise = this.authApi.loginWithThirdPartyToken(secret.provider, secret.value, this.getLoginOptions())
      } else if (secret.secretType == AuthSecretType.EXTERNAL_AUTHENTICATION) {
        authResultPromise = this.authApi.loginWithThirdPartyToken(secret.oauthType, secret.value, this.getLoginOptions())
      } else if (secret.secretType == AuthSecretType.ICURE_CLOUD) {
        authResultPromise = this.authApi.loginWithCloudToken(secret.issuer, secret.value)
      } else {
        authResultPromise = this.authApi.login({ username: this.login, password: secret.value }, this.getLoginOptions())
      }
    }
    return authResultPromise.then(
      (authResult) => {
        const { token, refreshToken } = authResult
        if (!token || !refreshToken) throw new Error('Internal error: login succeeded but no token was returned. Unsupported backend version?')
        const claims = decodeJwtClaims(token)
        const authClassLevel = claims['tac']
        if (!authClassLevel || typeof authClassLevel !== 'number') {
          if (minimumAuthenticationClassLevel > 0) {
            throw new Error('Internal error: authClassLevel is not a number. Unsupported backend version?')
          } else return { success: { token, refreshToken } }
        }
        if (authClassLevel < minimumAuthenticationClassLevel) {
          return { failure: DoGetTokenResultFailureReason.INVALID_AUTH_CLASS_LEVEL }
        } else {
          return { success: { token, refreshToken } }
        }
      },
      (error) => {
        if (!(error instanceof XHRError)) throw error
        if (error instanceof LoginLockedError) {
          // Too many authentication failures (429): any secret of a login with username is refused until the lock ends
          return { failure: DoGetTokenResultFailureReason.LOCKED }
        } else if (error.statusCode == 401 || error.statusCode == 412) {
          // Password is wrong (401) or unacceptable (e.g. too short, 412)
          return { failure: DoGetTokenResultFailureReason.INVALID_PW_OR_TOKEN }
        } else if (error.statusCode == 406) {
          // Password is correct, but 2fa token is not
          return { failure: DoGetTokenResultFailureReason.INVALID_2FA }
        } else if (error.statusCode == 417) {
          // Password is correct, but the user has 2fa enabled and no 2fa token was provided
          return { failure: DoGetTokenResultFailureReason.NEEDS_2FA }
        } else throw error
      }
    )
  }

  /**
   * The login location, with the current group (after a group switch) as preferred group.
   */
  private getLoginOptions(): LoginOptions {
    return this.groupId != undefined ? { ...this.loginLocation, groupId: this.groupId } : this.loginLocation
  }

  async switchedGroup(newGroupId: string): Promise<TokenProvider> {
    const groupSwitchedTokens = this.cachedRefreshToken
      ? await this.authApi.switchGroup(this.cachedRefreshToken, newGroupId).then(
          (response) => {
            if (!response.token || !response.refreshToken)
              throw new Error('Internal error: group switch succeeded but no token was returned. Unsupported backend version?')
            return { token: response.token, refreshToken: response.refreshToken }
          },
          () => ({ token: undefined, refreshToken: undefined })
        )
      : { token: undefined, refreshToken: undefined }
    return new TokenProvider(
      this.login,
      newGroupId,
      this.currentLongLivedSecret ? { value: this.currentLongLivedSecret.value, type: undefined } : undefined,
      groupSwitchedTokens.token,
      groupSwitchedTokens.refreshToken,
      this.authApi,
      this.authSecretProvider,
      this.debugLog,
      this.loginLocation
    )
  }

  private updateCachedSecret(details: AuthSecretDetails) {
    switch (details.secretType) {
      case AuthSecretType.PASSWORD:
        this.currentLongLivedSecret = { value: details.value, type: ServerAuthenticationClass.PASSWORD }
        break
      case AuthSecretType.LONG_LIVED_TOKEN:
        this.currentLongLivedSecret = { value: details.value, type: ServerAuthenticationClass.LONG_LIVED_TOKEN }
        break
      case AuthSecretType.EXTERNAL_AUTHENTICATION:
        if (longLivedOAuthTokens.has(details.oauthType)) {
          this.currentLongLivedSecret = {
            value: details.value,
            type: ServerAuthenticationClass.EXTERNAL_AUTHENTICATION,
            oauthType: details.oauthType,
          }
        }
        break
    }
  }
}
type DoGetTokenResult = { success: { token: string; refreshToken: string } } | { failure: DoGetTokenResultFailureReason }
enum DoGetTokenResultFailureReason {
  NEEDS_2FA,
  INVALID_2FA,
  INVALID_PW_OR_TOKEN,
  INVALID_AUTH_CLASS_LEVEL,
  LOCKED,
}
enum RetrievedTokenType {
  CACHED,
  REFRESHED,
  NEW,
}

enum SmartAuthServiceState {
  INITIAL,
  DONE_INITIAL,
  REATTEMPT,
  REATTEMPTED_WITH_NEW_UNBOUND_TOKEN,
  REATTEMPTED_WITH_AUTH_CLASS_SPECIFIC_TOKEN,
  EXPECT_REQUEST_WITH_SPECIFIC_AUTH_CLASS,
  TERMINAL_ERROR,
}
class SmartAuthService implements AuthService {
  private currentState:
    | { id: SmartAuthServiceState.INITIAL }
    | { id: SmartAuthServiceState.DONE_INITIAL; initialToken: string }
    | { id: SmartAuthServiceState.REATTEMPT; initialToken: string; initialError: Error }
    | { id: SmartAuthServiceState.REATTEMPTED_WITH_NEW_UNBOUND_TOKEN }
    | { id: SmartAuthServiceState.REATTEMPTED_WITH_AUTH_CLASS_SPECIFIC_TOKEN }
    | { id: SmartAuthServiceState.EXPECT_REQUEST_WITH_SPECIFIC_AUTH_CLASS; errorFromNewToken: Error }
    | { id: SmartAuthServiceState.TERMINAL_ERROR; error: Error } = { id: SmartAuthServiceState.INITIAL }

  constructor(private readonly tokenProvider: TokenProvider) {}

  async jwtGetter(): Promise<{ token: string; refreshToken: string | undefined }> {
    const token = await this.getAuthToken(undefined)
    return { token, refreshToken: undefined }
  }

  async getAuthHeaders(minimumAuthenticationClassLevel: number | undefined): Promise<Array<XHR.Header>> {
    return [new XHR.Header('Authorization', `Bearer ${await this.getAuthToken(minimumAuthenticationClassLevel)}`)]
  }

  private async getAuthToken(minimumAuthenticationClassLevel: number | undefined): Promise<string> {
    switch (this.currentState.id) {
      case SmartAuthServiceState.INITIAL:
        if (minimumAuthenticationClassLevel != undefined) {
          throw new Error('Illegal state: cannot ask for a specific auth class level at the first request attempt.')
        } else {
          const { token } = await this.tokenProvider.getCachedOrRefreshedOrNewToken()
          this.currentState = { id: SmartAuthServiceState.DONE_INITIAL, initialToken: token }
          return token
        }
      case SmartAuthServiceState.REATTEMPT:
        if (minimumAuthenticationClassLevel != undefined) {
          const token = await this.tokenProvider.getNewTokenWithClass(minimumAuthenticationClassLevel)
          this.currentState = { id: SmartAuthServiceState.REATTEMPTED_WITH_AUTH_CLASS_SPECIFIC_TOKEN }
          return token
        } else {
          const { token } = await this.tokenProvider.getCachedOrRefreshedOrNewToken()
          if (token == this.currentState.initialToken) throw this.currentState.initialError
          this.currentState = { id: SmartAuthServiceState.REATTEMPTED_WITH_NEW_UNBOUND_TOKEN }
          return token
        }
      case SmartAuthServiceState.EXPECT_REQUEST_WITH_SPECIFIC_AUTH_CLASS:
        if (minimumAuthenticationClassLevel != undefined) {
          const token = await this.tokenProvider.getNewTokenWithClass(minimumAuthenticationClassLevel)
          this.currentState = { id: SmartAuthServiceState.REATTEMPTED_WITH_AUTH_CLASS_SPECIFIC_TOKEN }
          return token
        } else throw this.currentState.errorFromNewToken
      case SmartAuthServiceState.TERMINAL_ERROR:
        throw this.currentState.error
      default:
        throw new Error(`Illegal state: cannot get token in state ${this.currentState.id}.`)
    }
  }

  invalidateHeader(error: Error): void {
    switch (this.currentState.id) {
      case SmartAuthServiceState.DONE_INITIAL:
        this.currentState = { id: SmartAuthServiceState.REATTEMPT, initialToken: this.currentState.initialToken, initialError: error }
        break
      case SmartAuthServiceState.REATTEMPTED_WITH_NEW_UNBOUND_TOKEN:
        this.currentState = { id: SmartAuthServiceState.EXPECT_REQUEST_WITH_SPECIFIC_AUTH_CLASS, errorFromNewToken: error }
        break
      case SmartAuthServiceState.REATTEMPTED_WITH_AUTH_CLASS_SPECIFIC_TOKEN:
        this.currentState = { id: SmartAuthServiceState.TERMINAL_ERROR, error: error }
        break
      default:
        throw new Error(`Illegal state: cannot invalidate header in state ${this.currentState.id}.`)
    }
  }
}
