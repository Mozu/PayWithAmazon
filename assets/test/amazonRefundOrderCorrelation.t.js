/**
 * Unit tests for the refund-time order-correlation stamp
 * (`paymenthelper.ensureOrderCorrelationForRefund`, called from `creditPaymentV2`).
 *
 * Why these matter: orders imported from an external storefront (Magento/HCL)
 * never pass Kibo checkout, so their charge permission has no customInformation
 * and the refund IPN cannot find the Kibo order. The stamp must fill an empty
 * field only, and must never stop the refund itself from being created.
 */

'use strict';

var assert = require('assert');

function loadPaymentHelper(overrides) {
  var sdkPath = require.resolve('../src/amazon/v2/sdk');
  var helperPath = require.resolve('../src/amazon/paymenthelper');
  var calls = [];
  overrides = overrides || {};

  var fakeSdk = {
    configure: function () {},
    getCharge: function (chargeId) {
      calls.push('getCharge:' + chargeId);
      return overrides.getCharge ? overrides.getCharge(chargeId) : Promise.resolve({ chargePermissionId: 'S01-1111111-2222222' });
    },
    getChargePermission: function (id) {
      calls.push('getChargePermission:' + id);
      return overrides.getChargePermission
        ? overrides.getChargePermission(id)
        : Promise.resolve({ merchantMetadata: { merchantReferenceId: 'HCL-1', customInformation: null } });
    },
    updateChargePermission: function (id, payload) {
      calls.push({ update: id, payload: payload });
      return overrides.updateChargePermission ? overrides.updateChargePermission(id, payload) : Promise.resolve({});
    },
    createRefund: function () {
      calls.push('createRefund');
      return Promise.resolve({
        refundId: 'S01-1111111-2222222-R000001',
        refundAmount: { amount: '10.00' },
        statusDetails: { state: 'RefundInitiated' }
      });
    }
  };

  require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: function () { return fakeSdk; } };
  delete require.cache[helperPath];

  return { helper: require('../src/amazon/paymenthelper'), calls: calls };
}

var context = { apiContext: { tenantId: '37025', siteId: '59169' } };
var refundAction = { amount: 10, currencyCode: 'USD' };

function capturedPayment(paymentType) {
  return {
    id: 'payment-1',
    orderId: 'order-1',
    paymentType: paymentType || 'PayWithAmazonV2',
    interactions: [{ status: 'Captured', gatewayTransactionId: 'S01-1111111-2222222-C000001' }]
  };
}

function updates(calls) {
  return calls.filter(function (c) { return typeof c === 'object'; });
}

describe('creditPaymentV2 refund-time order correlation', function () {
  it('fills empty customInformation (only that field) before creating the refund', function () {
    var loaded = loadPaymentHelper();

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment()).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      var u = updates(loaded.calls);
      assert.strictEqual(u.length, 1);
      assert.strictEqual(u[0].update, 'S01-1111111-2222222');
      assert.deepStrictEqual(Object.keys(u[0].payload.merchantMetadata), ['customInformation']);
      assert.deepStrictEqual(JSON.parse(u[0].payload.merchantMetadata.customInformation), {
        tenantId: 37025, siteId: 59169, orderId: 'order-1', paymentId: 'payment-1'
      });
      assert.ok(loaded.calls.indexOf(u[0]) < loaded.calls.indexOf('createRefund'), 'stamp must happen before the refund');
    });
  });

  it('does not touch customInformation that is already set', function () {
    var loaded = loadPaymentHelper({
      getChargePermission: function () {
        return Promise.resolve({ merchantMetadata: { customInformation: '{"tenantId":1,"siteId":2,"orderId":"other"}' } });
      }
    });

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment()).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      assert.strictEqual(updates(loaded.calls).length, 0);
      assert.ok(loaded.calls.indexOf('createRefund') >= 0);
    });
  });

  it('still creates the refund when getCharge fails', function () {
    var loaded = loadPaymentHelper({ getCharge: function () { return Promise.reject(new Error('Amazon Pay API error: 500')); } });

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment()).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      assert.strictEqual(updates(loaded.calls).length, 0);
      assert.ok(loaded.calls.indexOf('createRefund') >= 0);
    });
  });

  it('still creates the refund when Amazon rejects the update', function () {
    var loaded = loadPaymentHelper({
      updateChargePermission: function () { return Promise.reject(new Error('Amazon Pay API error: 400 - InvalidParameterValue')); }
    });

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment()).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      assert.strictEqual(updates(loaded.calls).length, 1);
      assert.ok(loaded.calls.indexOf('createRefund') >= 0);
    });
  });

  it('still creates the refund when getChargePermission throws synchronously', function () {
    var loaded = loadPaymentHelper({ getChargePermission: function () { throw new Error('boom'); } });

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment()).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      assert.ok(loaded.calls.indexOf('createRefund') >= 0);
    });
  });

  it('still creates the refund when Amazon hangs past the time limit', function () {
    var loaded = loadPaymentHelper({ getCharge: function () { return new Promise(function () {}); } });
    loaded.helper.refundCorrelationTimeoutMs = 20;

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment()).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      assert.strictEqual(updates(loaded.calls).length, 0);
      assert.ok(loaded.calls.indexOf('createRefund') >= 0);
    });
  });

  it('skips the stamp for legacy v1 payments', function () {
    var loaded = loadPaymentHelper();

    return loaded.helper.creditPaymentV2(context, {}, refundAction, capturedPayment('PayWithAmazon')).then(function (result) {
      assert.strictEqual(result.status, 'CreditPending');
      assert.deepStrictEqual(loaded.calls, ['createRefund']);
    });
  });
});
