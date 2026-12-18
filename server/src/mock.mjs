// Deterministic mock backend. Activated with env TIA_MOCK=1.
// Exists so the full MCP protocol + tool surface can be validated on any
// machine without a live TIA Portal instance.

export const MOCK = process.env.TIA_MOCK === '1';

const state = {
  opened: [],
  created: [],
  imported: [],
  deleted: [],
  compiled: false,
  downloaded: false,
  saved: false,
  closed: false,
};

function ok(data, action) {
  return { ok: true, data, error: null, action, mock: true };
}

export function mockCall(action, params) {
  switch (action) {
    case 'probe_environment':
      return ok({
        platform: 'win32',
        is64BitProcess: true,
        powershell: '5.1.19041.6456',
        dotnetFramework: '4.0.30319.42000',
        installations: [
          {
            version: 'V21', versionNum: 21,
            installDir: 'C:\\Program Files\\Siemens\\Automation\\Portal V21',
            fileVersion: '21.0.0.0',
            apiVersions: [{ apiVersion: 'V21', apiDir: 'C:\\Program Files\\Siemens\\Automation\\Portal V21\\PublicAPI\\V21\\net48', modular: true }],
          },
          {
            version: 'V17', versionNum: 17,
            installDir: 'C:\\Program Files\\Siemens\\Automation\\Portal V17',
            fileVersion: '17.0.0.0',
            apiVersions: [{ apiVersion: 'V17', apiDir: 'C:\\Program Files\\Siemens\\Automation\\Portal V17\\PublicAPI\\V17', modular: false }],
          },
        ],
        runningProcesses: [],
        opennessGroups: [
          { group: 'Siemens TIA Openness', existsInSam: true, presentInToken: true },
          { group: 'TIA Engineer', existsInSam: true, presentInToken: true },
        ],
        tokenHasOpennessGroup: true,
        hints: ['MOCK MODE: 数据为示例，不代表真实 TIA 状态。'],
      }, action);

    case 'list_instances':
      return ok({ instances: [{ pid: 12345, projectPath: 'D:\\PLC\\Demo\\Demo.ap17', isValid: true }], opennessVersion: 'V17' }, action);

    case 'list_projects':
      return ok({
        projectsOnDisk: (params.folder ? [{
          path: `${params.folder}\\Demo.ap17`, name: 'Demo', version: '.ap17', size: 245760, modified: '2026-01-01T00:00:00',
        }] : []),
        openProjects: [{ name: 'Demo', path: 'D:\\PLC\\Demo\\Demo.ap17' }],
        opennessVersion: 'V17',
      }, action);

    case 'get_project_info':
      return ok({
        name: 'Demo', path: params.projectPath || 'D:\\PLC\\Demo\\Demo.ap17',
        devices: [{ name: 'PLC_1', type: 'S7-1500' }], plcs: ['PLC_1'], opennessVersion: 'V17',
      }, action);

    case 'list_devices':
      return ok({
        devices: [{
          name: 'PLC_1', type: 'S7-1500',
          deviceItems: [{ name: 'CPU 1516-3 PN/DP', type: 'CPU' }, { name: 'DI 32x24VDC', type: 'DI' }],
        }], opennessVersion: 'V17',
      }, action);

    case 'list_blocks':
      return ok({
        plc: params.plcName || 'PLC_1',
        blocks: [
          { name: 'Main', type: 'OB', number: 1 },
          { name: 'FB_Motor', type: 'FB', number: 10 },
          { name: 'FC_Utils', type: 'FC', number: 20 },
          { name: 'DB_Motor_Instance', type: 'InstanceDB', number: 10 },
        ], opennessVersion: 'V17',
      }, action);

    case 'read_block_source':
      return ok({
        plc: params.plcName || 'PLC_1', block: params.blockName || 'Main',
        exportedFile: `${params.blockName || 'Main'}.xml`, format: '.xml', contentLength: 312,
        content: '<?xml version="1.0" encoding="utf-8"?><Document type="SimaticML">...</Document>',
        opennessVersion: 'V17',
      }, action);

    case 'list_device_types':
      return ok({
        filter: params.filter || 'S7-1500', total: 2,
        types: [
          { typeIdentifier: 'OrderNumber:6ES7 511-1AK02-0AB0/V2.8', articleNumber: '6ES7 511-1AK02-0AB0', typeName: 'CPU 1511-1 PN', version: 'V2.8', description: 'SIMATIC S7-1500 CPU 1511-1 PN', catalogPath: 'S7-1500/CPU' },
          { typeIdentifier: 'OrderNumber:6ES7 1214-1AG40-0XB0/V4.2', articleNumber: '6ES7 214-1AG40-0XB0', typeName: 'CPU 1214C DC/DC/DC', version: 'V4.2', description: 'SIMATIC S7-1200 CPU 1214C', catalogPath: 'S7-1200/CPU' },
        ], opennessVersion: 'V17',
      }, action);

    case 'add_device': {
      const name = params.name || 'PLC_1';
      return ok({
        device: name, deviceType: 'DeviceImpl',
        typeIdentifier: params.typeIdentifier || 'OrderNumber:6ES7 511-1AK02-0AB0/V2.8',
        plcs: [name], saved: !!params.save, opennessVersion: 'V17',
      }, action);
    }

    case 'create_project': {
      const rec = { name: params.projectName, path: params.projectPath };
      state.created.push(rec);
      return ok({ ...rec, opennessVersion: 'V17' }, action);
    }

    case 'open_project': {
      state.opened.push(params.projectPath);
      return ok({ name: 'Demo', path: params.projectPath, plcs: ['PLC_1'], opennessVersion: 'V17' }, action);
    }

    case 'save_project':
      state.saved = true;
      return ok({ name: 'Demo', saved: true, opennessVersion: 'V17' }, action);

    case 'close_project':
      state.closed = true;
      return ok({ name: 'Demo', closed: true, opennessVersion: 'V17' }, action);

    case 'import_scl': {
      state.imported.push(...(params.sourceFiles || []));
      return ok({
        plc: params.plcName || 'PLC_1', imported: params.sourceFiles || [],
        generationMessageCount: 0, messages: [], opennessVersion: 'V17',
      }, action);
    }

    case 'create_block':
      return ok({ plc: params.plcName || 'PLC_1', block: params.blockName, opennessVersion: 'V17' }, action);

    case 'delete_block':
      state.deleted.push(params.blockName);
      return ok({ plc: params.plcName || 'PLC_1', deleted: params.blockName, opennessVersion: 'V17' }, action);

    case 'compile':
      state.compiled = true;
      return ok({
        plc: params.plcName || 'PLC_1', state: 'Compiled', errorCount: 0, warningCount: 0,
        errors: [], warnings: [], opennessVersion: 'V17',
      }, action);

    case 'download':
      state.downloaded = true;
      return ok({ plc: params.plcName || 'PLC_1', state: 'Completed', detail: 'mock download', opennessVersion: 'V17' }, action);

    case 'export_block':
      return ok({
        plc: params.plcName || 'PLC_1', block: params.blockName, outputDir: params.outputDir,
        files: [`${params.outputDir}\\${params.blockName}.xml`], opennessVersion: 'V17',
      }, action);

    default:
      return { ok: false, data: null, error: { message: `未知 Action: ${action}`, kind: 'bad_input' }, action, mock: true };
  }
}

export function mockStateSnapshot() {
  return JSON.parse(JSON.stringify(state));
}
