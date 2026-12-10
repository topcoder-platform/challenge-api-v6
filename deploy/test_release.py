import unittest

import release


class ProductionPolicyTest(unittest.TestCase):
    manifest = {'region': 'us-east-1', 'accountId': '409275337247'}

    def setUp(self):
        self.app = {'name': release.SERVICE, 'secrets': [{'name': 'EXISTING', 'valueFrom': '/existing'}]}
        self.sidecar = {'name': 'metrics'}
        self.task = {'containerDefinitions': [self.sidecar, self.app]}

    def test_binding_is_idempotent_and_scoped_to_the_application(self):
        for _ in range(2):
            release.bind_production_policy(self.task, self.manifest)
        self.assertEqual(self.app['secrets'], [
            {'name': 'EXISTING', 'valueFrom': '/existing'},
            {'name': 'JWT_ISSUER_POLICIES', 'valueFrom':
             'arn:aws:ssm:us-east-1:409275337247:parameter/config/common/global-appvar/JWT_ISSUER_POLICIES'},
        ])
        self.assertEqual(self.sidecar, {'name': 'metrics'})

    def test_conflicting_policy_stops_the_release(self):
        self.app['secrets'].append({'name': 'JWT_ISSUER_POLICIES', 'valueFrom': '/other'})
        with self.assertRaises(release.tcdeploy.DeployError):
            release.bind_production_policy(self.task, self.manifest)
