#!/usr/bin/env python3
"""Release the prebuilt Challenge image with the pinned ECS deployment suite."""
from pathlib import Path
import sys

sys.path.insert(0, '/tmp/tc-deploy-scripts')
import tcdeploy

SERVICE = 'challenge-api-v6'
PARAMETER = '/config/common/global-appvar/JWT_ISSUER_POLICIES'


def bind_production_policy(request, manifest):
    """Bind the reviewed production parameter on the Challenge container."""
    prefix = f"arn:aws:ssm:{manifest['region']}:{manifest['accountId']}:parameter"
    app, = [c for c in request['containerDefinitions'] if c['name'] == SERVICE]
    name = 'JWT_ISSUER_POLICIES'
    if any(e['name'] == name for e in app.get('environment', [])):
        raise tcdeploy.DeployError('Review the existing plaintext Challenge issuer policy')
    secrets = app.setdefault('secrets', [])
    refs = [s['valueFrom'] for s in secrets if s['name'] == name]
    if not refs:
        secrets.append({'name': name, 'valueFrom': prefix + PARAMETER})
    elif refs not in ([PARAMETER], [prefix + PARAMETER]):
        raise tcdeploy.DeployError('Review the existing Challenge issuer policy binding')


def main(path):
    manifest = tcdeploy.read_manifest(path)
    if manifest['environment'] == 'prod':
        if (manifest['service'] != SERVICE or manifest['accountId'] != '409275337247'
                or manifest['region'] != 'us-east-1'):
            raise tcdeploy.DeployError('Unexpected production Challenge deployment target')
        render = tcdeploy.task_request

        def render_challenge(manifest, task, tags, images, health_checks=None):
            request = render(manifest, task, tags, images, health_checks)
            bind_production_policy(request, manifest)
            return request

        tcdeploy.task_request = render_challenge
    args = ['deploy', '--manifest', str(path)]
    for container in manifest['images']:
        args.extend(['--image', container + '=challenge-api-v6:candidate'])
    tcdeploy.main(args)


if __name__ == '__main__':
    try:
        main(Path(sys.argv[1]))
    except tcdeploy.DeployError as error:
        sys.exit(f'Deployment stopped: {error}')
    except (ValueError, KeyError, TypeError, OSError):
        sys.exit('Deployment stopped: invalid input or response')
