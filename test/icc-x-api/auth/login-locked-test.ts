import 'isomorphic-fetch'
import { expect } from 'chai'
import { IccAuthApi, LoginLockedError } from '../../../index'
import { XHR } from '../../../icc-api/api/XHR'
import XHRError = XHR.XHRError
import { LoginCredentials } from '../../../icc-api/model/LoginCredentials'
import { AuthenticationResponse } from '../../../icc-api/model/AuthenticationResponse'
import { b2a } from '../../../icc-api/model/ModelHelper'
import { AuthSecretDetails, AuthSecretType, SmartAuthProvider } from '../../../icc-x-api/auth/SmartAuthProvider'
import { JwtBridgedAuthService } from '../../../icc-x-api/auth/JwtBridgedAuthService'

describe('Locked login', () => {
  function authApiAnswering(status: number, body: string): IccAuthApi {
    return new IccAuthApi('http://localhost', {}, undefined, () => Promise.resolve(new Response(body, { status })))
  }

  async function loginError(authApi: IccAuthApi): Promise<any> {
    try {
      await authApi.login(new LoginCredentials({ username: 'username', password: 'password' }), { projectId: 'p' })
    } catch (e) {
      return e
    }
    throw new Error('Login was expected to fail')
  }

  it('A 429 with the LoginLockedException detail is a LoginLockedError', async () => {
    const error = await loginError(
      authApiAnswering(429, JSON.stringify({ message: 'Temporary lock, too many authentication failures', exceptionDetail: 'LoginLockedException' }))
    )
    expect(error).to.be.instanceOf(LoginLockedError)
    expect(error).to.be.instanceOf(XHRError)
    expect(error.statusCode).to.equal(429)
  })

  it('A 429 without the LoginLockedException detail stays a generic XHRError', async () => {
    for (const body of ['Too many requests', JSON.stringify({ message: 'Too many requests' })]) {
      const error = await loginError(authApiAnswering(429, body))
      expect(error).to.be.instanceOf(XHRError)
      expect(error).to.not.be.instanceOf(LoginLockedError)
    }
  })

  it('A wrong password is not a LoginLockedError', async () => {
    const error = await loginError(authApiAnswering(401, JSON.stringify({ message: 'Unauthorized', exceptionDetail: 'LoginLockedException' })))
    expect(error).to.be.instanceOf(XHRError)
    expect(error).to.not.be.instanceOf(LoginLockedError)
  })

  /**
   * Fake login: secrets in `locked` are locked, `valid` succeed, `needs2fa` need a 2fa token (`<secret>|<code>`), anything else is wrong.
   */
  class FakeLockingAuthApi extends IccAuthApi {
    locked = new Set<string>()
    valid = new Set<string>()
    needs2fa = new Set<string>()

    constructor() {
      super('http://localhost', {})
    }

    login(body: LoginCredentials): Promise<AuthenticationResponse> {
      const password = body.password!
      const error = (status: number) => new XHRError('', JSON.stringify({ message: 'error' }), status, 'error', new Headers())
      if (this.locked.has(password)) return Promise.reject(new LoginLockedError(error(429)))
      if (this.valid.has(password)) {
        const exp = Math.floor(Date.now() / 1000) + 3600
        return Promise.resolve(
          new AuthenticationResponse({
            token: `jwt.${b2a(JSON.stringify({ exp }))}.signature`,
            refreshToken: `refresh.${b2a(JSON.stringify({ exp: exp * 10 }))}.signature`,
          })
        )
      }
      if (this.needs2fa.has(password)) return Promise.reject(error(417))
      if (this.needs2fa.has(password.split('|')[0])) return Promise.reject(error(406))
      return Promise.reject(error(401))
    }
  }

  type SecretRequest = { acceptedSecrets: AuthSecretType[]; previousAttempts: string[]; lastAttemptLocked: boolean }

  function scriptedSecretProvider(secrets: AuthSecretDetails[]) {
    const requests: SecretRequest[] = []
    return {
      requests,
      provider: {
        getSecret: async (
          acceptedSecrets: AuthSecretType[],
          previousAttempts: AuthSecretDetails[],
          isUpgradeRequest: boolean,
          lastAttemptLocked: boolean
        ): Promise<AuthSecretDetails> => {
          requests.push({ acceptedSecrets, previousAttempts: previousAttempts.map((x) => x.value), lastAttemptLocked })
          const next = secrets.shift()
          if (!next) throw new Error('No more secrets')
          return next
        },
      },
    }
  }

  const password = (value: string): AuthSecretDetails => ({ value, secretType: AuthSecretType.PASSWORD })

  it('SmartAuthProvider - tells the secret provider that the last secret was locked, without counting it as a failed attempt', async () => {
    const authApi = new FakeLockingAuthApi()
    authApi.locked.add('locked')
    authApi.valid.add('good')
    const { provider, requests } = scriptedSecretProvider([password('wrong'), password('locked'), password('good')])
    const smart = await SmartAuthProvider.initialise(authApi, 'username', provider, { projectId: 'p' }, { debugLog: false })
    await smart.getAuthService().getAuthHeaders()
    expect(requests.map(({ previousAttempts, lastAttemptLocked }) => ({ previousAttempts, lastAttemptLocked }))).to.deep.equal([
      { previousAttempts: [], lastAttemptLocked: false },
      { previousAttempts: ['wrong'], lastAttemptLocked: false },
      { previousAttempts: ['wrong'], lastAttemptLocked: true },
    ])
  })

  it('SmartAuthProvider - asks for a secret if the cached secret is locked', async () => {
    const authApi = new FakeLockingAuthApi()
    authApi.locked.add('cached')
    authApi.valid.add('good')
    const { provider, requests } = scriptedSecretProvider([password('good')])
    const smart = await SmartAuthProvider.initialise(
      authApi,
      'username',
      provider,
      { projectId: 'p' },
      { initialSecret: { password: 'cached' }, debugLog: false } // pragma: allowlist secret
    )
    await smart.getAuthService().getAuthHeaders()
    expect(requests.map(({ previousAttempts, lastAttemptLocked }) => ({ previousAttempts, lastAttemptLocked }))).to.deep.equal([
      { previousAttempts: [], lastAttemptLocked: true },
    ])
  })

  it('SmartAuthProvider - asks again for the 2fa token if the login is locked during the 2fa step', async () => {
    const authApi = new FakeLockingAuthApi()
    authApi.needs2fa.add('pw')
    authApi.locked.add('pw|111111')
    authApi.valid.add('pw|222222')
    const totp = (value: string): AuthSecretDetails => ({ value, secretType: AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN })
    const { provider, requests } = scriptedSecretProvider([password('pw'), totp('111111'), totp('222222')])
    const smart = await SmartAuthProvider.initialise(authApi, 'username', provider, { projectId: 'p' }, { debugLog: false })
    await smart.getAuthService().getAuthHeaders()
    expect(requests.slice(1)).to.deep.equal([
      { acceptedSecrets: [AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN], previousAttempts: [], lastAttemptLocked: false },
      { acceptedSecrets: [AuthSecretType.TWO_FACTOR_AUTHENTICATION_TOKEN], previousAttempts: [], lastAttemptLocked: true },
    ])
  })

  it('JwtBridgedAuthService - a locked login is thrown as a LoginLockedError, and the next request logs in again', async () => {
    const authApi = new FakeLockingAuthApi()
    authApi.locked.add('password')
    const service = new JwtBridgedAuthService(authApi, 'username', 'password', {}, undefined, { projectId: 'p' })
    let error: any
    try {
      await service.getAuthHeaders()
    } catch (e) {
      error = e
    }
    expect(error).to.be.instanceOf(LoginLockedError)
    authApi.locked.delete('password')
    authApi.valid.add('password')
    const headers = await service.getAuthHeaders()
    expect(headers[0].data).to.match(/^Bearer jwt\./)
  })
})
