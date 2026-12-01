// 芯片交割：设备借用、现场换芯片、回收确认和外借前检查。
// 关键不变量：旧芯片在 returned_at 被确认前不得再次外借。
import { conflict, notFound, unprocessable } from './errors.mjs';
import { parseTime } from './time.mjs';

export class ChipLedger {
  constructor(store) {
    this.store = store;
  }

  leasesOf(chip) {
    return this.store
      .rows('leases')
      .filter((row) => row.chip === chip)
      .sort((a, b) => (a._ms_from ?? 0) - (b._ms_from ?? 0));
  }

  swapsOf(chip) {
    return this.store
      .rows('swaps')
      .filter((row) => row.old_chip === chip || row.new_chip === chip)
      .sort((a, b) => (a._ms_effective_at ?? 0) - (b._ms_effective_at ?? 0));
  }

  // 某时点芯片实际由谁持有，考虑借用起止与换芯片交割。
  holderAt(chip, atMs) {
    const leases = this.leasesOf(chip).filter((row) => row._ms_from !== null && row._ms_from <= atMs);
    const holders = new Set();
    for (const lease of leases) {
      const end = lease._ms_returned_at ?? Infinity;
      if (atMs <= end) holders.add(lease.rider);
    }
    for (const swap of this.swapsOf(chip)) {
      if (atMs < swap._ms_effective_at) continue;
      if (swap.old_chip === chip) holders.delete(swap.rider);
      if (swap.new_chip === chip) holders.add(swap.rider);
    }
    if (holders.size !== 1) return null;
    const [rider] = holders;
    const lease = leases.filter((row) => row.rider === rider).at(-1);
    return { rider, lease: lease?.id ?? null, since: lease?.from ?? null };
  }

  // 一枚芯片此刻的归属：在某骑手处、在回收点，或状态不明。
  // 换芯片交割后，旧芯片离手但未确认收回，停在更换站待核对。
  locateChip(chip, nowMs = Date.now()) {
    if (!chip) throw unprocessable('MISSING_CHIP', '需要提供芯片编号');
    const leases = this.leasesOf(chip);
    if (leases.length === 0) {
      return {
        chip,
        status: 'unknown',
        holder: null,
        station: null,
        returned_at: null,
        requires_return_confirmation: false,
        leases: []
      };
    }

    const holder = this.holderAt(chip, nowMs);
    const lastSwapOut = this.swapsOf(chip).filter((swap) => swap.old_chip === chip).at(-1);
    if (holder) {
      return {
        chip,
        status: 'with_rider',
        holder,
        station: null,
        returned_at: null,
        requires_return_confirmation: false,
        leases: leases.map(lite)
      };
    }

    // 已交割离手但回收未确认：停在更换站，不得再次外借。
    if (lastSwapOut && lastSwapOut._ms_effective_at <= nowMs) {
      // 回收可能被记录在任意借用上；确认以该芯片存在已收回归还为准。
      const anyReturned = leases.some((row) => row.returned_at !== null
        && row._ms_returned_at !== null && row._ms_returned_at >= lastSwapOut._ms_effective_at);
      const returnRecord = this.store
        .rows('returns')
        .find((row) => row.chip === chip && parseTime(row.at) >= lastSwapOut._ms_effective_at);
      if (!anyReturned && !returnRecord) {
        return {
          chip,
          status: 'at_station_awaiting_review',
          holder: null,
          station: lastSwapOut.station,
          returned_at: null,
          requires_return_confirmation: true,
          last_swap: lastSwapOut.id,
          leases: leases.map(lite)
        };
      }
      return {
        chip,
        status: 'at_station',
        holder: null,
        station: returnRecord?.station ?? lastSwapOut.station,
        returned_at: returnRecord?.at ?? null,
        requires_return_confirmation: false,
        last_swap: lastSwapOut.id,
        leases: leases.map(lite)
      };
    }

    // 尚未借出但已排定未来借用：保留，不得外借。
    const reserved = leases.find((row) => row._ms_from !== null && row._ms_from > nowMs);
    if (reserved) {
      return {
        chip,
        status: 'reserved',
        holder: { rider: reserved.rider, lease: reserved.id, since: reserved.from },
        station: null,
        returned_at: null,
        requires_return_confirmation: false,
        leases: leases.map(lite)
      };
    }

    const lease = leases.at(-1);
    return {
      chip,
      status: 'at_station',
      holder: null,
      station: null,
      last_lease: lease.id,
      returned_at: lease.returned_at,
      requires_return_confirmation: false,
      leases: leases.map(lite)
    };
  }

  // 外借前的硬性检查：旧一次借用必须确认收回，且不得与其他骑手重叠。
  assertAvailable(chip, { from }) {
    const fromMs = parseTime(from, 'from');
    const leases = this.leasesOf(chip);
    const unreturned = leases.find((row) => row.returned_at === null);
    if (unreturned) {
      throw conflict('CHIP_NOT_RETURNED', `芯片 ${chip} 的借用 ${unreturned.id} 尚未确认收回，不能再次外借`, {
        lease: unreturned.id,
        rider: unreturned.rider
      });
    }
    const overlap = leases.find((row) => {
      if (row.returned_at === null || row._ms_returned_at === null) return false;
      return row._ms_from < fromMs && fromMs < row._ms_returned_at;
    });
    if (overlap) {
      throw conflict('LEASE_OVERLAP', `芯片 ${chip} 在 ${overlap.id} 的借期内，不能从 ${from} 起再借出`, {
        lease: overlap.id
      });
    }
    const future = leases.find((row) => row._ms_from > fromMs);
    if (future) {
      throw conflict('LEASE_OVERLAP', `芯片 ${chip} 已登记从 ${future.from} 起的借用 ${future.id}`, {
        lease: future.id
      });
    }
    return { chip, from };
  }

  async lease({ chip, rider, from, id }, actor) {
    const riderRow = this.store.get('riders', rider);
    if (!riderRow) throw notFound('UNKNOWN_RIDER', `未登记的骑手：${rider}`);
    this.assertAvailable(chip, { rider, from });
    const row = {
      id: id ?? `L-${chip}-${rider}-${Date.parse(from)}`,
      chip,
      rider,
      from,
      returned_at: null
    };
    const result = await this.store.put('leases', row, { source: 'lease-desk', actor });
    return result;
  }

  // 换芯片：记录两枚设备与骑手，在 effective_at 交割。
  // 新芯片必须先满足可外借条件，旧芯片短暂离手也不得被别的站同时借走。
  async swap({ id, station, rider, old_chip, new_chip, effective_at }, actor) {
    if (!this.store.get('riders', rider)) throw notFound('UNKNOWN_RIDER', `未登记的骑手：${rider}`);
    if (old_chip === new_chip) throw unprocessable('SAME_CHIP', '新旧芯片不能相同');
    const at = parseTime(effective_at, 'effective_at');
    const current = this.holderAt(old_chip, at);
    if (!current || current.rider !== rider) {
      throw conflict('CHIP_NOT_WITH_RIDER', `芯片 ${old_chip} 在交割时点不由 ${rider} 持有`, {
        holder: current
      });
    }
    // 新芯片必须处在可外借状态：没有未确认的借用，也没有仍未收回的交割。
    const open = this.leasesOf(new_chip).find((row) => row.returned_at === null);
    if (open) {
      throw conflict('CHIP_NOT_RETURNED', `备用芯片 ${new_chip} 仍在借用 ${open.id} 中，不能交割`, {
        lease: open.id
      });
    }
    const lastSwapIn = this.swapsOf(new_chip).filter((swap) => swap.new_chip === new_chip).at(-1);
    const lastSwapOut = this.swapsOf(new_chip).filter((swap) => swap.old_chip === new_chip).at(-1);
    const stillOut = lastSwapIn && (!lastSwapOut || lastSwapOut._ms_effective_at <= lastSwapIn._ms_effective_at);
    if (stillOut) {
      throw conflict('CHIP_NOT_RETURNED', `备用芯片 ${new_chip} 已交割给 ${lastSwapIn.rider}，回收未确认，不能交割`, {
        swap: lastSwapIn.id
      });
    }
    const swapId = id ?? `V-${old_chip}-${new_chip}-${at}`;
    const result = await this.store.put('swaps', {
      id: swapId,
      station,
      rider,
      old_chip,
      new_chip,
      effective_at
    }, { source: 'station', actor });

    // 交割同时给出新芯片的借用，旧芯片的归还留待回收确认。
    const riderRow = this.store.get('riders', rider);
    const existingLease = this.leasesOf(new_chip).find((row) => row.rider === rider && row.returned_at === null);
    if (!existingLease) {
      await this.store.put('leases', {
        id: `L-${new_chip}-${rider}-${at}`,
        chip: new_chip,
        rider,
        from: effective_at,
        returned_at: null
      }, { source: 'station', actor });
    }
    return result;
  }

  // 回收确认。登记 returned_at 后芯片才可再借。
  async returnChip({ chip, lease, at, station }, actor) {
    const rows = lease
      ? [this.store.get('leases', lease)].filter(Boolean)
      : this.leasesOf(chip).filter((row) => row.returned_at === null);
    if (rows.length === 0) throw notFound('NO_OPEN_LEASE', `芯片 ${chip ?? ''} 没有待回收的借用`);
    const target = rows.at(-1);
    if (target.chip !== chip && chip) throw conflict('LEASE_MISMATCH', `借用 ${target.id} 对应芯片 ${target.chip}`);
    if (target.returned_at !== null) {
      return { duplicate: true, lease: target.id, returned_at: target.returned_at };
    }
    const returnedAt = at ?? new Date().toISOString();
    if (parseTime(returnedAt, 'returned_at') < target._ms_from) {
      throw unprocessable('RETURN_BEFORE_LEASE', '回收时间早于借出时间');
    }
    await this.store.replace('leases', target.id, { ...publicLease(target), returned_at: returnedAt }, {
      source: station ?? 'station',
      actor
    });
    return { duplicate: false, lease: target.id, chip: target.chip, returned_at: returnedAt };
  }
}

function lite(row) {
  return {
    id: row.id,
    rider: row.rider,
    from: row.from,
    returned_at: row.returned_at
  };
}

function publicLease(row) {
  return { id: row.id, chip: row.chip, rider: row.rider, from: row.from, returned_at: row.returned_at };
}
