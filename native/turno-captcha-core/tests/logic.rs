//! Captain's two small pieces of puzzle logic, on boards and score tables a test writes by hand:
//! the greedy pairing of icon clips and the one swap that completes a line.

use turno_captcha_core::plan::{assign_pairs, find_swap, lines};

#[test]
fn lines_cover_rows_columns_and_diagonals_of_three() {
    let all = lines(3, 3);
    // Three rows, three columns and two diagonals.
    assert_eq!(all.len(), 8);
    assert!(all.contains(&vec![0, 1, 2]));
    assert!(all.contains(&vec![0, 3, 6]));
    assert!(all.contains(&vec![0, 4, 8]));
    assert!(all.contains(&vec![2, 4, 6]));
    assert!(lines(2, 3).is_empty());
}

#[test]
fn the_swap_that_completes_a_row_is_found_the_rest_of_the_board_left_alone() {
    // 0 0 1 / 2 2 0 / 1 1 2: the top row needs a 0, and the cell at 5 holds one.
    let board = [0u8, 0, 1, 2, 2, 0, 1, 1, 2];
    let swap = find_swap(&board, 3).expect("a swap completes a line");
    let (a, b) = swap;
    let mut done = board;
    done.swap(a, b);
    assert_eq!(
        (board[a], board[b]),
        (1, 0),
        "the odd cell and the cell holding its kind"
    );
    assert!(
        lines(3, 3)
            .iter()
            .any(|line| line.iter().all(|&i| done[i] == done[line[0]])),
        "after the swap a line is complete"
    );
}

#[test]
fn a_board_that_already_has_a_line_has_nothing_to_swap() {
    let board = [3u8, 3, 3, 1, 2, 1, 2, 1, 2];
    assert_eq!(find_swap(&board, 3), None);
}

#[test]
fn a_board_of_another_size_is_refused() {
    assert_eq!(find_swap(&[1, 2, 3, 4], 3), None);
    assert_eq!(find_swap(&[], 0), None);
}

#[test]
fn pairing_takes_the_best_unclaimed_partner_and_leaves_a_weak_one_alone() {
    let scores = vec![vec![0.9, 0.2], vec![0.8, 0.95], vec![0.1, 0.1]];
    // The second row likes the second clip more, but the first row took it first.
    assert_eq!(assign_pairs(&scores, 0.4), vec![Some(0), Some(1), None]);
}

#[test]
fn pairing_prefers_a_clear_match_over_an_earlier_weak_one() {
    let scores = vec![vec![0.45, 0.85], vec![0.9, 0.5]];
    assert_eq!(assign_pairs(&scores, 0.4), vec![Some(1), Some(0)]);
}
