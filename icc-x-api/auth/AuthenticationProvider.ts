import { AuthService } from './AuthService'
import { IccAuthApi, LoginLocation } from '../../icc-api'
import { JwtBridgedAuthService } from './JwtBridgedAuthService'
import { NoAuthService } from './NoAuthService'
import { BasicAuthService } from './BasicAuthService'
import { JwtAuthService } from './JwtAuthService'
import { UserGroup } from '../../icc-api/model/UserGroup'

/**
 * @internal you should not implement this interface yourself.
 */
export interface AuthenticationProvider {
  /**
   * @internal this method is meant for internal use only and may be changed without notice
   */
  getAuthService(): AuthService

  /**
   * @internal this method is meant for internal use only and may be changed without notice
   * Gives a new authentication provider for the same user and authentication method but for a different iCure group
   * @param newGroupId id of the new group to switch to
   * @param matches the list of groups the user is in, containing also the group-specific id of the user. Note that users with same login username but
   * different password are considered as if they are different users and should not appear in these matches. You can get this list by calling
   * {@link IccUserApi.getMatchingUsers} authenticated.
   * @return a new authentication provider
   */
  switchGroup(newGroupId: string, matches: Array<UserGroup>): Promise<AuthenticationProvider>

  getIcureTokens(): Promise<{ token: string; refreshToken: string } | undefined>
}

export class JwtAuthenticationProvider implements AuthenticationProvider {
  getIcureTokens(): Promise<{ token: string; refreshToken: string } | undefined> {
    return this.jwtAuth.getIcureTokens()
  }

  private readonly jwtAuth: JwtAuthService | JwtBridgedAuthService

  /**
   * @internal
   * @param authApi
   * @param loginLocation where to login when a new login is needed, see {@link LoginLocation}
   * @param username
   * @param password
   * @param jwtAuth
   * @param icureToken
   */
  constructor(
    private readonly authApi: IccAuthApi,
    private readonly loginLocation: LoginLocation,
    private readonly username?: string,
    private readonly password?: string,
    jwtAuth?: JwtAuthService | JwtBridgedAuthService,
    icureToken?: { token: string; refreshToken: string }
  ) {
    const composedAuth =
      jwtAuth ??
      (!!username && !!password
        ? new JwtBridgedAuthService(
            authApi,
            username!,
            password!,
            {},
            icureToken ? { authJwt: icureToken.token, refreshJwt: icureToken.refreshToken } : undefined,
            loginLocation
          )
        : icureToken
        ? new JwtAuthService(authApi, { authJwt: icureToken.token, refreshJwt: icureToken.refreshToken })
        : undefined)
    if (!composedAuth) {
      throw new Error('No authentication method provided')
    }
    this.jwtAuth = composedAuth
  }

  getAuthService(): AuthService {
    return this.jwtAuth
  }

  async switchGroup(newGroupId: string, matches: Array<UserGroup>): Promise<AuthenticationProvider> {
    const switchInfo = await switchJwtAuth(this.authApi, this.jwtAuth, this.username, this.password, newGroupId, matches, this.loginLocation)
    return new JwtAuthenticationProvider(
      this.authApi,
      switchInfo.switchedLoginLocation,
      switchInfo.loginForGroup,
      this.password,
      switchInfo.switchedJwtAuth
    )
  }
}

export class BasicAuthenticationProvider implements AuthenticationProvider {
  getIcureTokens(): Promise<{ token: string; refreshToken: string } | undefined> {
    return Promise.resolve() as Promise<undefined>
  }

  constructor(private username: string, private password: string) {}

  getAuthService(): AuthService {
    return new BasicAuthService(this.username, this.password)
  }

  async switchGroup(newGroupId: string, matches: Array<UserGroup>): Promise<AuthenticationProvider> {
    return Promise.resolve(new BasicAuthenticationProvider(loginForGroup(newGroupId, matches), this.password))
  }
}

export class NoAuthenticationProvider implements AuthenticationProvider {
  getAuthService(): AuthService {
    return new NoAuthService()
  }

  getIcureTokens(): Promise<{ token: string; refreshToken: string } | undefined> {
    return Promise.resolve() as Promise<undefined>
  }

  async switchGroup(newGroupId: string, matches: Array<UserGroup>): Promise<AuthenticationProvider> {
    return Promise.resolve(new NoAuthenticationProvider())
  }
}

/**
 * @internal
 */
function loginForGroup(groupId: string, matches: Array<UserGroup>): string {
  const matchForGroup = matches.find((x) => x.groupId === groupId)
  if (!matchForGroup?.userId) {
    throw new Error(`Can't switch to group ${groupId} for the current user.`)
  }
  return `${groupId}/${matchForGroup.userId}`
}

/**
 * @internal
 * Creates a jwtAuth from an existing one in order to switch group
 */
async function switchJwtAuth(
  authApi: IccAuthApi,
  jwtAuth: JwtAuthService | JwtBridgedAuthService,
  username: string | undefined,
  password: string | undefined,
  newGroupId: string,
  matches: Array<UserGroup>,
  loginLocation: LoginLocation
): Promise<{ loginForGroup: string; switchedJwtAuth: JwtAuthService | JwtBridgedAuthService; switchedLoginLocation: LoginLocation }> {
  const refreshToken = jwtAuth.isInErrorState() ? undefined : await jwtAuth.refreshToken
  const switchedJwtInfo = refreshToken ? await authApi.switchGroup(refreshToken, newGroupId).catch(() => undefined as any) : undefined
  const updatedLogin = loginForGroup(newGroupId, matches)
  const switchedLoginLocation = loginLocationAfterSwitch(loginLocation, newGroupId)
  const switchedJwtAuth =
    !!username && !!password
      ? new JwtBridgedAuthService(
          authApi,
          updatedLogin,
          password,
          {},
          switchedJwtInfo?.token && switchedJwtInfo?.refreshToken
            ? { authJwt: switchedJwtInfo.token, refreshJwt: switchedJwtInfo.refreshToken }
            : undefined,
          switchedLoginLocation
        )
      : new JwtAuthService(
          authApi,
          switchedJwtInfo?.token && switchedJwtInfo?.refreshToken
            ? { authJwt: switchedJwtInfo.token, refreshJwt: switchedJwtInfo.refreshToken }
            : undefined
        )
  return { loginForGroup: updatedLogin, switchedJwtAuth, switchedLoginLocation }
}

/**
 * @internal
 * The login location to use after switching to another group. A group id location must follow the switch, else a new login with the
 * group-specific username (`groupId/userId`) of the new group would target the previous group, and fail if the new group is outside its scope.
 * A project id location is kept as is.
 */
function loginLocationAfterSwitch(loginLocation: LoginLocation, newGroupId: string): LoginLocation {
  return 'groupId' in loginLocation ? { groupId: newGroupId } : loginLocation
}
