import math

from arenabots_tanks import params
from arenabots_tanks.arena import Layout, generate_layout


def _rect_point_dist(block, x, y):
    cx, cy, hw, hh = block
    dx = max(abs(x - cx) - hw, 0.0)
    dy = max(abs(y - cy) - hh, 0.0)
    return math.hypot(dx, dy)


def _overlap(a, b):
    return abs(a[0] - b[0]) < a[2] + b[2] and abs(a[1] - b[1]) < a[3] + b[3]


def test_layout_symmetric_and_clear():
    half = params.ARENA_SIZE / 2
    for seed in range(200):
        lay = generate_layout(seed)
        assert isinstance(lay, Layout)
        assert 6 <= len(lay.blocks) <= 10 and len(lay.blocks) % 2 == 0, seed
        (x0, y0, yaw0), (x1, y1, yaw1) = lay.spawns
        assert math.isclose(x0, -x1) and math.isclose(y0, -y1), seed
        for blk in lay.blocks:
            cx, cy, hw, hh = blk
            assert any(
                math.isclose(o[0], -cx, abs_tol=1e-9)
                and math.isclose(o[1], -cy, abs_tol=1e-9)
                and math.isclose(o[2], hw)
                and math.isclose(o[3], hh)
                for o in lay.blocks
            ), (seed, blk)
            assert abs(cx) + hw <= half and abs(cy) + hh <= half, (seed, blk)
            for sx, sy, _ in lay.spawns:
                assert _rect_point_dist(blk, sx, sy) >= 1.0, (seed, blk)
        for i, a in enumerate(lay.blocks):
            for b in lay.blocks[i + 1:]:
                assert not _overlap(a, b), (seed, a, b)


def test_spawns_face_centre():
    lay = generate_layout(3)
    for x, y, yaw in lay.spawns:
        want = math.atan2(-y, -x)
        d = (yaw - want + math.pi) % (2 * math.pi) - math.pi
        assert abs(d) < 1e-9
        assert abs(x) > 2.0 and abs(y) > 2.0  # in a corner


def test_layout_deterministic():
    assert generate_layout(7) == generate_layout(7)
    layouts = [generate_layout(s) for s in range(50)]
    distinct = {tuple(map(tuple, l.blocks)) for l in layouts}
    assert len(distinct) >= 45
