import { IccAuthApi, LoginLocation, LoginOptions } from '../../../icc-api'
import { UserGroup } from '../../../icc-api/model/UserGroup'
import { JwtAuthenticationProvider } from '../../../icc-x-api/auth/AuthenticationProvider'
import { LoginCredentials } from '../../../icc-api/model/LoginCredentials'
import { AuthenticationResponse } from '../../../icc-api/model/AuthenticationResponse'
import { b2a } from '../../../icc-api/model/ModelHelper'
import { expect } from 'chai'
import { JwtBridgedAuthService } from '../../../icc-x-api/auth/JwtBridgedAuthService'
import { AuthService } from '../../../icc-x-api/auth/AuthService'
import { JwtAuthService } from '../../../icc-x-api/auth/JwtAuthService'
import { XHR } from '../../../icc-api/api/XHR'
import XHRError = XHR.XHRError
import { JwtError } from '../../../icc-x-api/auth/JwtError'
import { BasicAuthService } from '../../../icc-x-api/auth/BasicAuthService'
import { NoAuthService } from '../../../icc-x-api/auth/NoAuthService'
import { AuthSecretDetails, AuthSecretType, SmartAuthProvider } from '../../../icc-x-api/auth/SmartAuthProvider'

describe('JWT provider resiliency test', () => {
  function generateJwt() {
    return `jwt.${b2a(JSON.stringify({ exp: 1000 }))}.${Math.floor(100000 + Math.random() * 900000)}`
  }

  function generateRefreshJwt() {
    return `refreshJwt.${b2a(JSON.stringify({ exp: new Date().getTime() * 10 }))}.${Math.floor(100000 + Math.random() * 900000)}`
  }

  const fakeLoginLocation: LoginLocation = { projectId: 'fake-project' }

  class FakeAuthApi extends IccAuthApi {
    refreshException: Error | undefined | null
    loginException: Error | undefined | null
    jwt = `jwt.${b2a(JSON.stringify({ exp: 1000 }))}.signature`
    loginCalls: { username?: string; thirdParty?: string; options: LoginOptions }[] = []
    refreshJwt = `refreshJwt.${b2a(JSON.stringify({ exp: new Date().getTime() * 10 }))}.signature`

    constructor() {
      super('', {})
    }

    login(body: LoginCredentials, options: LoginOptions): Promise<AuthenticationResponse> {
      if (!!this.loginException) {
        throw this.loginException
      }
      this.loginCalls.push({ username: body.username, options })

      this.jwt = generateJwt()
      this.refreshJwt = generateRefreshJwt()
      return Promise.resolve(
        new AuthenticationResponse({
          token: this.jwt,
          refreshToken: this.refreshJwt,
        })
      )
    }

    loginWithThirdPartyToken(thirdParty: string, token: string, options: LoginOptions): Promise<AuthenticationResponse> {
      this.loginCalls.push({ thirdParty, options })
      this.jwt = generateJwt()
      this.refreshJwt = generateRefreshJwt()
      return Promise.resolve(new AuthenticationResponse({ token: this.jwt, refreshToken: this.refreshJwt }))
    }

    switchGroup(refreshJWT: string, groupId: string): Promise<AuthenticationResponse> {
      // Forces a new login after a switch
      return Promise.reject(new XHRError('', '', 500, 'Unsupported', new Headers()))
    }

    refreshAuthenticationJWT(refreshJWT: string): Promise<AuthenticationResponse> {
      if (!!this.refreshException) {
        throw this.refreshException
      }

      this.jwt = generateJwt()
      return Promise.resolve(
        new AuthenticationResponse({
          token: this.jwt,
          refreshToken: this.refreshJwt ?? generateRefreshJwt(),
        })
      )
    }
  }

  async function expectThrowOnGetHeaders(service: AuthService): Promise<void> {
    let caught: Error | null = null
    try {
      await service.getAuthHeaders()
    } catch (e) {
      caught = e as Error
    }
    expect(caught).not.to.be.null
    expect(caught).to.be.instanceof(JwtError)
  }

  it('JwtBridgedAuthService - If the login fails for any type of error it is possible to retry', async () => {
    const errors: Error[] = [
      new Error('A generic error'),
      new XHRError('', '', 403, 'FORBIDDEN', new Headers()),
      new XHRError('', '', 503, 'TIMEOUT', new Headers()),
    ]
    for (const e of errors) {
      const fakeAuthApi = new FakeAuthApi()
      const authService = new JwtBridgedAuthService(fakeAuthApi, 'username', 'password', {}, undefined, fakeLoginLocation)

      fakeAuthApi.loginException = e
      await expectThrowOnGetHeaders(authService)

      fakeAuthApi.loginException = null
      const firstHeader = await authService.getAuthHeaders()
      expect(firstHeader[0].data).to.be.equal(`Bearer ${fakeAuthApi.jwt}`)
    }
  })

  async function jwtBridgedTest(error: Error, loginAfterError: boolean) {
    const fakeAuthApi = new FakeAuthApi()
    const authService = new JwtBridgedAuthService(fakeAuthApi, 'username', 'password', {}, undefined, fakeLoginLocation)

    fakeAuthApi.refreshException = null
    const firstHeader = await authService.getAuthHeaders()
    const initialJwt = fakeAuthApi.jwt
    const initialRefresh = fakeAuthApi.refreshJwt
    expect(firstHeader[0].data).to.be.equal(`Bearer ${initialJwt}`)

    fakeAuthApi.refreshException = error
    await expectThrowOnGetHeaders(authService)

    fakeAuthApi.refreshException = null
    const secondHeader = await authService.getAuthHeaders()
    const secondJwt = fakeAuthApi.jwt
    const secondRefresh = fakeAuthApi.refreshJwt
    expect(secondHeader[0].data).to.be.equal(`Bearer ${secondJwt}`)
    expect(secondJwt).not.to.be.equal(initialJwt)
    if (loginAfterError) {
      expect(secondRefresh).not.to.be.equal(initialRefresh)
    } else {
      expect(secondRefresh).to.be.equal(initialRefresh)
    }
  }

  it('JwtBridgedAuthService - If the refresh fails for a generic error, it is possible to retry', async () => {
    const error = new Error('A generic error')
    await jwtBridgedTest(error, false)
  })

  it('JwtBridgedAuthService - If the refresh fails for a 500 error, the login is performed again', async () => {
    const error = new XHRError('', '', 500, 'INTERNAL SERVER ERROR', new Headers())
    await jwtBridgedTest(error, false)
  })

  it('JwtBridgedAuthService - If the refresh fails for a 400 error, the login is performed again', async () => {
    const error = new XHRError('', '', 403, 'FORBIDDEN', new Headers())
    await jwtBridgedTest(error, true)
  })

  it('JwtAuthService - If the refresh fails for an error, it is possible to retry', async () => {
    const fakeAuthApi = new FakeAuthApi()
    const error = new Error('A generic error')
    const initialJwt = generateJwt()
    const initialRefresh = generateRefreshJwt()
    const authService = new JwtAuthService(fakeAuthApi, { authJwt: initialJwt, refreshJwt: initialRefresh })

    fakeAuthApi.refreshException = error
    await expectThrowOnGetHeaders(authService)

    fakeAuthApi.refreshException = null
    const secondHeader = await authService.getAuthHeaders()
    const secondJwt = fakeAuthApi.jwt
    expect(secondHeader[0].data).to.be.equal(`Bearer ${secondJwt}`)
    expect(secondJwt).not.to.be.equal(initialJwt)
  })

  it('A BasicAuthService does not have a jwtGetter property', async () => {
    const service = new BasicAuthService('username', 'password') as AuthService
    expect(service.jwtGetter).to.be.undefined
  })

  it('A NoAuthService does not have a jwtGetter property', async () => {
    const service = new NoAuthService() as AuthService
    expect(service.jwtGetter).to.be.undefined
  })

  it('A JwtBridgedAuthService supports the jwtGetter', async () => {
    const fakeAuthApi = new FakeAuthApi()
    const authService = new JwtBridgedAuthService(fakeAuthApi, 'username', 'password', {}, undefined, fakeLoginLocation) as AuthService
    expect(authService.jwtGetter).not.to.be.undefined

    if (!!authService.jwtGetter) {
      const token = await authService.jwtGetter()

      expect(token?.token).to.be.equal(fakeAuthApi.jwt)
    }
  })

  it('A JwtAuthService supports the jwtGetter', async () => {
    const initialJwt = generateJwt()
    const initialRefresh = generateRefreshJwt()
    const fakeAuthApi = new FakeAuthApi()
    const jwtService = new JwtAuthService(fakeAuthApi, { authJwt: initialJwt, refreshJwt: initialRefresh }) as AuthService
    expect(jwtService.jwtGetter).not.to.be.undefined

    if (!!jwtService.jwtGetter) {
      const token = await jwtService.jwtGetter()

      expect(token?.token).to.be.equal(initialJwt)
    }
  })

  it('A SmartAuthService supports the jwtGetter', async () => {
    const authApi = new FakeAuthApi()
    const authProvider = await SmartAuthProvider.initialise(
      authApi,
      'username',
      {
        getSecret: async (acceptedSecrets: AuthSecretType[], previousAttempts: AuthSecretDetails[]) => {
          return { value: 'wrong', secretType: AuthSecretType.LONG_LIVED_TOKEN } // pragma: allowlist secret
        },
      },
      fakeLoginLocation
    )
    const service = authProvider.getAuthService()

    expect(service.jwtGetter).not.to.be.undefined

    if (!!service.jwtGetter) {
      const token = await service.jwtGetter()

      expect(token?.token).to.be.equal(authApi.jwt)
    }
  })

  function jwtExpiringIn(seconds: number, extraClaims: { [k: string]: any } = {}) {
    return `jwt.${b2a(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds, ...extraClaims }))}.${Math.floor(
      100000 + Math.random() * 900000
    )}`
  }

  // JwtBridgedAuthService considers a token expired 30 seconds before its actual expiration (expiry buffer).
  for (const [description, secondsToExpiry] of [
    ['expired a few seconds ago', -5],
    ['about to expire', 5],
    ['within the expiry buffer', 25],
  ] as const) {
    it(`JwtBridgedAuthService - refreshes a token that is ${description} instead of sending it`, async () => {
      const fakeAuthApi = new FakeAuthApi()
      const initialJwt = jwtExpiringIn(secondsToExpiry)
      const authService = new JwtBridgedAuthService(
        fakeAuthApi,
        'username',
        'password',
        {},
        { authJwt: initialJwt, refreshJwt: generateRefreshJwt() },
        fakeLoginLocation
      )
      const headers = await authService.getAuthHeaders()
      expect(headers[0].data).to.not.equal(`Bearer ${initialJwt}`)
      expect(headers[0].data).to.equal(`Bearer ${fakeAuthApi.jwt}`)
    })
  }

  for (const [description, secondsToExpiry] of [
    ['just outside the expiry buffer', 40],
    ['still valid for a long time', 3600],
  ] as const) {
    it(`JwtBridgedAuthService - uses a token that is ${description} without refreshing it`, async () => {
      const fakeAuthApi = new FakeAuthApi()
      const initialJwt = jwtExpiringIn(secondsToExpiry)
      const authService = new JwtBridgedAuthService(
        fakeAuthApi,
        'username',
        'password',
        {},
        { authJwt: initialJwt, refreshJwt: generateRefreshJwt() },
        fakeLoginLocation
      )
      const headers = await authService.getAuthHeaders()
      expect(headers[0].data).to.equal(`Bearer ${initialJwt}`)
    })
  }

  it('SmartAuthProvider - if a password is not good enough for the required auth class, asks for a different kind of secret', async () => {
    const passwordAuthClass = 20
    const shortLivedTokenAuthClass = 40
    const password = 'the-password' // pragma: allowlist secret
    const shortLivedToken = 'the-short-lived-token'
    class AuthClassAuthApi extends FakeAuthApi {
      login(body?: LoginCredentials): Promise<AuthenticationResponse> {
        const tac = body?.password === password ? passwordAuthClass : body?.password === shortLivedToken ? shortLivedTokenAuthClass : undefined
        if (tac === undefined) return Promise.reject(new XHRError('', '', 401, 'Unauthorized', new Headers()))
        return Promise.resolve(new AuthenticationResponse({ token: jwtExpiringIn(3600, { tac }), refreshToken: jwtExpiringIn(86400) }))
      }
    }
    const askedSecretTypes: AuthSecretType[][] = []
    const authProvider = await SmartAuthProvider.initialise(
      new AuthClassAuthApi(),
      'username',
      {
        getSecret: async (acceptedSecrets: AuthSecretType[]) => {
          askedSecretTypes.push(acceptedSecrets)
          if (askedSecretTypes.length > 2) throw new Error('Asked for a secret too many times')
          return acceptedSecrets.includes(AuthSecretType.PASSWORD)
            ? { value: password, secretType: AuthSecretType.PASSWORD }
            : { value: shortLivedToken, secretType: AuthSecretType.SHORT_LIVED_TOKEN }
        },
      },
      fakeLoginLocation,
      { initialAuthToken: jwtExpiringIn(3600), initialRefreshToken: jwtExpiringIn(86400), debugLog: false }
    )
    // Simulate a request that got a 401 asking for a higher auth class, as XHR.sendCommand does.
    const service = authProvider.getAuthService()
    await service.getAuthHeaders()
    service.invalidateHeader(new XHRError('', 'This operation requires an higher security context', 401, 'Unauthorized', new Headers()))
    const headers = await service.getAuthHeaders(shortLivedTokenAuthClass)

    expect(askedSecretTypes).to.have.length(2)
    expect(askedSecretTypes[0]).to.include(AuthSecretType.PASSWORD)
    expect(askedSecretTypes[1]).to.not.include(AuthSecretType.PASSWORD)
    expect(askedSecretTypes[1]).to.include(AuthSecretType.SHORT_LIVED_TOKEN)
    const tac = JSON.parse(Buffer.from(headers[0].data.substring('Bearer '.length).split('.')[1], 'base64').toString())['tac']
    expect(tac).to.equal(shortLivedTokenAuthClass)
  })

  describe('Login location', () => {
    const matches = [new UserGroup({ groupId: 'g1', userId: 'u1' }), new UserGroup({ groupId: 'g2', userId: 'u2' })]

    it('JwtAuthenticationProvider - a group id location follows a group switch', async () => {
      const authApi = new FakeAuthApi()
      const provider = new JwtAuthenticationProvider(authApi, { groupId: 'g1' }, 'username', 'password')
      await provider.getAuthService().getAuthHeaders()
      const switched = await provider.switchGroup('g2', matches)
      await switched.getAuthService().getAuthHeaders()
      expect(authApi.loginCalls).to.deep.equal([
        { username: 'username', options: { groupId: 'g1' } },
        { username: 'g2/u2', options: { groupId: 'g2' } },
      ])
    })

    it('JwtAuthenticationProvider - a project id location is kept on a group switch', async () => {
      const authApi = new FakeAuthApi()
      const provider = new JwtAuthenticationProvider(authApi, { projectId: 'p' }, 'username', 'password')
      await provider.getAuthService().getAuthHeaders()
      const switched = await provider.switchGroup('g2', matches)
      await switched.getAuthService().getAuthHeaders()
      expect(authApi.loginCalls).to.deep.equal([
        { username: 'username', options: { projectId: 'p' } },
        { username: 'g2/u2', options: { projectId: 'p' } },
      ])
    })

    it('JwtBridgedAuthService - third party logins use the login location', async () => {
      const authApi = new FakeAuthApi()
      const service = new JwtBridgedAuthService(authApi, undefined, undefined, { google: 'token' }, undefined, { projectId: 'p' })
      await service.getAuthHeaders()
      expect(authApi.loginCalls).to.deep.equal([{ thirdParty: 'google', options: { projectId: 'p' } }])
    })

    const passwordProvider = {
      getSecret: async (): Promise<AuthSecretDetails> => ({ value: 'password', secretType: AuthSecretType.PASSWORD }), // pragma: allowlist secret
    }

    it('SmartAuthProvider - sends the project id with the login group id, and the new group after a switch', async () => {
      const authApi = new FakeAuthApi()
      const provider = await SmartAuthProvider.initialise(
        authApi,
        'username',
        passwordProvider,
        { projectId: 'p' },
        { loginGroupId: 'g1', debugLog: false }
      )
      await provider.getAuthService().getAuthHeaders()
      const switched = await provider.switchGroup('g2', matches)
      await switched.getAuthService().getAuthHeaders()
      expect(authApi.loginCalls).to.deep.equal([
        { username: 'username', options: { projectId: 'p', groupId: 'g1' } },
        { username: 'username', options: { projectId: 'p', groupId: 'g2' } },
      ])
    })

    it('SmartAuthProvider - a group id location follows a group switch', async () => {
      const authApi = new FakeAuthApi()
      const provider = await SmartAuthProvider.initialise(authApi, 'username', passwordProvider, { groupId: 'g1' }, { debugLog: false })
      await provider.getAuthService().getAuthHeaders()
      const switched = await provider.switchGroup('g2', matches)
      await switched.getAuthService().getAuthHeaders()
      expect(authApi.loginCalls).to.deep.equal([
        { username: 'username', options: { groupId: 'g1' } },
        { username: 'username', options: { groupId: 'g2' } },
      ])
    })

    it('SmartAuthProvider - rejects a login group id different from the group id location', async () => {
      let error: Error | undefined
      try {
        await SmartAuthProvider.initialise(new FakeAuthApi(), 'username', passwordProvider, { groupId: 'g1' }, { loginGroupId: 'g2' })
      } catch (e) {
        error = e as Error
      }
      expect(error).to.not.be.undefined
    })
  })
})
