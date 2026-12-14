import { IcureApi, IcureApiOptions, KeyPair, LoginLocation, RSAUtilsImpl, ShaVersion } from '../../icc-x-api'
import { TestVars } from '@icure/test-setup/types'
import { TestKeyStorage, TestStorage } from './TestStorage'
import { TestCryptoStrategies } from './TestCryptoStrategies'
import 'isomorphic-fetch'

/**
 * Logs in to the test group of the environment, unless another login location is given.
 */
export const TestApi = async function (
  env: TestVars,
  username: string,
  password: string,
  crypto: Crypto = typeof window !== 'undefined' ? window.crypto : typeof self !== 'undefined' ? self.crypto : ({} as Crypto),
  keyPair?: KeyPair<CryptoKey>,
  options: IcureApiOptions = {},
  loginLocation: LoginLocation = { groupId: env.testGroupId }
): Promise<IcureApi> {
  const initialisedKeys = keyPair ?? (await new RSAUtilsImpl(crypto).generateKeyPair(ShaVersion.Sha256))
  return IcureApi.initialise(
    loginLocation,
    env.iCureUrl,
    {
      username,
      password,
    },
    new TestCryptoStrategies(initialisedKeys),
    crypto,
    typeof window !== 'undefined' ? window.fetch : typeof self !== 'undefined' ? self.fetch : fetch,
    {
      ...{
        storage: new TestStorage(),
        keyStorage: new TestKeyStorage(),
      },
      ...options,
    }
  )
}
